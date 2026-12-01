#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────
# BASIS · HSK Chain Mainnet (chain id 177) deploy
#
#   cp ../../agent/.env.example  ../../agent/.env   # fill PRIVATE_KEY + AGENT_ADDRESS
#   ./deploy-mainnet.sh
#
# Deploys BasisSession (+ BasisVault when DEPLOY_VAULT=1), opens the policy,
# then prints the two cast commands that fund the session.
# ─────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -f "$ROOT/agent/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/agent/.env"
  set +a
fi

: "${PRIVATE_KEY:?PRIVATE_KEY missing (put it in agent/.env, never in git)}"
: "${AGENT_ADDRESS:?AGENT_ADDRESS missing}"

export QUOTE_TOKEN="${USDT:-0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029}"
export RISK_TOKEN="${WHSK:-0xB210D2120d57b758EE163cFfb43e73728c471Cf1}"
export SWAP_ROUTER="${SWAP_ROUTER:-0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3}"
export V3_FACTORY="${V3_FACTORY:-0x972cA9D1662F5e029cD18327D29026532E84c742}"
export POOL_FEE_TIER="${POOL_FEE_TIER:-3000}"
export DEPLOY_VAULT="${DEPLOY_VAULT:-1}"

echo "→ chain 177 · router $SWAP_ROUTER · pool fee $POOL_FEE_TIER"

forge script script/Deploy.s.sol:Deploy \
  --rpc-url "${RPC_URL:-https://mainnet.hsk.xyz}" \
  --broadcast \
  --slow \
  -vv

echo
echo "Copy the two addresses printed above, then fund the session:"
cat <<'EOF'

  # 1. send USDT to the session
  cast send 0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029 \
    "transfer(address,uint256)" <SESSION_ADDRESS> 5000000 \
    --rpc-url https://mainnet.hsk.xyz --private-key $PRIVATE_KEY

  # 2. put them in agent/.env
  SESSION_ADDRESS=<SESSION_ADDRESS>
  VAULT_ADDRESS=<VAULT_ADDRESS>

  # 3. read-only check
  SESSION_ADDRESS=<SESSION_ADDRESS> node agent/agent.mjs --live --sim 3

  # 4. trade
  SESSION_ADDRESS=<SESSION_ADDRESS> node agent/agent.mjs --live

EOF
