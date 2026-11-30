// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BasisSession} from "../src/BasisSession.sol";
import {BasisVault} from "../src/BasisVault.sol";

interface Vm {
    function envAddress(string calldata) external view returns (address);
    function envUint(string calldata) external view returns (uint256);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
}

/// @notice Deploys a BASIS session and opens it with the given policy.
/// @dev Required environment:
///        PRIVATE_KEY        deployer/owner key
///        QUOTE_TOKEN        e.g. HSK mainnet USDT 0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029
///        RISK_TOKEN         e.g. HSK mainnet WHSK 0xB210D2120d57b758EE163cFfb43e73728c471Cf1
///        SWAP_ROUTER        HSKSwap router
///        AGENT_ADDRESS      the wallet the agent signs with
///      Optional:
///        MAX_TRADE_QUOTE    default 2e6   (2 USDT)
///        MIN_EDGE_BPS       default 100
///        MAX_DRAWDOWN_BPS   default 500
///        COOLDOWN_SEC       default 30
///        FAIR_MAX_AGE_SEC   default 60
///        VALID_DAYS         default 14
contract Deploy {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (address session, address vault) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address quote = vm.envAddress("QUOTE_TOKEN");
        address risk = vm.envAddress("RISK_TOKEN");
        address router = vm.envAddress("SWAP_ROUTER");
        address factory = vm.envAddress("V3_FACTORY");
        uint256 fee = _envOr("POOL_FEE_TIER", 3000);
        address agent = vm.envAddress("AGENT_ADDRESS");

        vm.startBroadcast(pk);
        session = address(new BasisSession(quote, risk, router, factory, uint24(fee)));
        BasisSession(session).setAgent(agent);
        BasisSession(session).setPolicy(
            BasisSession.Policy({
                maxTradeQuoteRaw: _envOr("MAX_TRADE_QUOTE", 2e6),
                minEdgeBps: uint16(_envOr("MIN_EDGE_BPS", 100)),
                maxDrawdownBps: uint16(_envOr("MAX_DRAWDOWN_BPS", 500)),
                dailyLossLimitBps: uint16(_envOr("DAILY_LOSS_LIMIT_BPS", 200)),
                maxBasisBps: uint16(_envOr("MAX_BASIS_BPS", 2000)),
                stopBps: uint16(_envOr("STOP_BPS", 120)),
                exitSlippageBps: uint16(_envOr("EXIT_SLIPPAGE_BPS", 100)),
                maxFairDeviationBps: 200,
                cooldownSec: uint32(_envOr("COOLDOWN_SEC", 30)),
                fairMaxAgeSec: uint32(_envOr("FAIR_MAX_AGE_SEC", 60)),
                validUntil: uint64(block.timestamp + _envOr("VALID_DAYS", 14) * 1 days)
            })
        );
        // The depositer vault is optional: deploy it when DEPLOY_VAULT=true.
        if (_envOr("DEPLOY_VAULT", 0) == 1) {
            vault = address(new BasisVault(quote, agent, session, agent));
        }

        vm.stopBroadcast();
    }

    function _envOr(string memory key, uint256 fallbackValue) internal view returns (uint256) {
        try vm.envUint(key) returns (uint256 v) {
            return v;
        } catch {
            return fallbackValue;
        }
    }
}
