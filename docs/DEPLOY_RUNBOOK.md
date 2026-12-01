# Deploy runbook (HSK Chain, chain ID 177)

How to deploy the Guard contract, fund it and open a session. Both scripts were rehearsed on a local fork of
the real chain on 30 Nov 2026 (block 30,856,916): the deploy succeeded against the real HSKSwap contracts and
the session opened with 100 USDT (`status = ACTIVE`). The mainnet run, source verification and the live agent
have **not** been done yet.

> **Keys.** Never paste a private key into a chat, a file in this repo, or a command line. Keep keys in a
> Foundry keystore (`cast wallet import <name> --interactive`) or in environment variables on your own machine.
> The scripts never read a key; you choose how to sign with `--account`.

## 1. Who does what

| Role | Does | Holds HSK? |
|---|---|---|
| **Owner** | deploys, funds, opens the session, changes limits, pauses, withdraws | **at least 4 HSK** at deploy time |
| **Strategy signer** | signs the trades the agent proposes (a software key on the agent machine) | no |
| **Risk signer** | signs only after its own independent check; can also force reduce-only | about 0.5 HSK (for the stop) |
| **Relayer** | sends the signed trade to the chain; anyone can | about 2 HSK (each trade costs about 0.13 HSK) |

The strategy signer and the risk signer must be different addresses, and neither should be the owner.

**Budget** (HSK is about $0.08). The deploy really costs about 1.4 HSK, but Foundry makes the account able to
cover the worst case (gas limit × a 1000 gwei maximum fee, about 3.7 HSK), so hold at least 4 HSK. Opening a
session costs about 0.15 HSK. The trading money is separate: **100 USDT** is plenty for the demo.

## 2. One-time setup (PowerShell, from `contracts/`)

```powershell
$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"
$OZ = (Resolve-Path ..\node_modules\@openzeppelin\contracts).Path.Replace('\','/')
cast wallet import owner --interactive
```

Another program named `forge` may sit earlier on your PATH; the first line puts Foundry's own first. The
`$OZ` path is needed so Foundry finds OpenZeppelin.

## 3. Rehearse on a fork first (free, recommended)

In a second terminal: `anvil --fork-url https://mainnet.hsk.xyz --port 8546`. Then:

```powershell
$env:OWNER_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"   # Anvil's public test account, local only
$env:FOUNDRY_BROADCAST = "broadcast-fork"                          # keeps rehearsal files out of broadcast/
forge script script/DeployGuard.s.sol:DeployGuard --rpc-url http://127.0.0.1:8546 --sender $env:OWNER_ADDRESS --unlocked --broadcast --remappings "@openzeppelin/contracts/=$OZ/"
```

A wrong address or a venue mismatch makes the constructor revert, so a successful deploy also proves the
router, factory, WHSK, USDT and pool agree with each other.

## 4. Deploy to mainnet

```powershell
Remove-Item Env:FOUNDRY_BROADCAST -ErrorAction SilentlyContinue
$env:OWNER_ADDRESS = "0x<your owner address>"
forge script script/DeployGuard.s.sol:DeployGuard --rpc-url https://mainnet.hsk.xyz --account owner --broadcast --remappings "@openzeppelin/contracts/=$OZ/"
```

The Guard is created **paused**. The script prints `guard: address 0x...`. Keep it, and commit
`contracts/broadcast/DeployGuard.s.sol/177/run-latest.json` with `git add -f`, since `contracts/broadcast/` is ignored
(the file holds the deploy transaction hash, no secrets).

Verify the source on Blockscout (**not yet run**; expect a partial match, because the
build uses `bytecode_hash = none`):

```powershell
forge verify-contract <guard address> src/TradingSessionGuard.sol:TradingSessionGuard --chain-id 177 --verifier blockscout --verifier-url https://hsk.blockscout.com/api/ --compiler-version 0.8.30 --num-of-optimizations 200 --constructor-args $(cast abi-encode "constructor(address,address,address,address,address,address,uint24)" <owner> 0xB210D2120d57b758EE163cFfb43e73728c471Cf1 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029 0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3 0x972cA9D1662F5e029cD18327D29026532E84c742 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC 3000)
```

## 5. Fund the Guard and open a session

Put the USDT in the owner wallet first. The script sends the allocation to the Guard and opens the session in
one go. Required environment:

```powershell
$env:GUARD_ADDRESS = "0x<guard>"
$env:STRATEGY_SIGNER = "0x<strategy signer address>"
$env:RISK_SIGNER = "0x<risk signer address>"
$env:STRATEGY_POLICY_HASH = (cast keccak "basis-gap-policy-v1")
forge script script/StartSession.s.sol:StartSession --rpc-url https://mainnet.hsk.xyz --account owner --broadcast --remappings "@openzeppelin/contracts/=$OZ/"
```

Defaults are sized for a small demo and can be overridden with environment variables (see the header of
`script/StartSession.s.sol`): 100 USDT allocated, at most 50 USDT per trade, 200 USDT per session and 100 USDT
per UTC day, 60 s between trades, 1% maximum slippage, a 72 hour session. Check the result:

```powershell
cast call $env:GUARD_ADDRESS "status()(uint8)" --rpc-url https://mainnet.hsk.xyz     # 1 = ACTIVE
cast call $env:GUARD_ADDRESS "allocatedQuoteRaw()(uint256)" --rpc-url https://mainnet.hsk.xyz
```

## 6. Stopping

All of these are owner-only except `enterReduceOnly`, which the risk signer can also call:

```powershell
cast send $env:GUARD_ADDRESS "enterReduceOnly(bytes32,bytes32)" 0x00 0x00 --rpc-url https://mainnet.hsk.xyz --account owner   # sells only from now on
cast send $env:GUARD_ADDRESS "pause()" --rpc-url https://mainnet.hsk.xyz --account owner                                       # no trades at all
cast send $env:GUARD_ADDRESS "withdrawAll()" --rpc-url https://mainnet.hsk.xyz --account owner                                 # pauses and returns everything to the owner
```

## 7. What these scripts do not do

They do not run the agent, create keys, or change limits mid-session (`updatePolicy` does that). The live
agent that signs and sends trades is the next piece of work.
