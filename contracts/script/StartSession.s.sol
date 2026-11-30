// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {TradingSessionGuard} from "../src/TradingSessionGuard.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function envBytes32(string calldata name) external view returns (bytes32);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
    function startBroadcast() external;
    function stopBroadcast() external;
}

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice Funds the Guard from the broadcaster (the owner) and opens a session with the given limits.
/// @dev Must be signed by the Guard's owner. Amounts are raw units: USDT has 6 decimals, WHSK 18.
///      The strategy and risk signers must be two different addresses; neither needs any HSK.
///
///      Required env:  GUARD_ADDRESS, STRATEGY_SIGNER, RISK_SIGNER, STRATEGY_POLICY_HASH (bytes32)
///      Optional env (defaults in brackets, sized for a small demo):
///        QUOTE_ALLOCATION [100 USDT]   RISK_ALLOCATION [0]        SESSION_HOURS [72]
///        MAX_BUY_PER_TRADE [50 USDT]   MAX_SESSION_BUY [200 USDT]  MAX_DAY_BUY [100 USDT]
///        MAX_INVENTORY [5000 WHSK]     MAX_SELL_PER_TRADE [5000 WHSK]
///        MIN_TRADE_INTERVAL_SEC [60]   MAX_SLIPPAGE_BPS [100]
///        MAX_QUOTE_AGE_SEC [30]        MAX_INTENT_TTL_SEC [60]
///        EXIT_MAX_PER_TRADE [5000 WHSK] EXIT_MIN_INTERVAL_SEC [10]  EXIT_EXTRA_HOURS [24]
///        SKIP_TRANSFER [0]  set to 1 if the Guard already holds the tokens
contract StartSession {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    address internal constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;

    function run() external {
        TradingSessionGuard guard = TradingSessionGuard(payable(vm.envAddress("GUARD_ADDRESS")));
        uint256 quoteAllocation = vm.envOr("QUOTE_ALLOCATION", 100e6);
        uint256 riskAllocation = vm.envOr("RISK_ALLOCATION", 0);

        uint64 validUntil = uint64(block.timestamp + vm.envOr("SESSION_HOURS", 72) * 1 hours);
        TradingSessionGuard.SessionPolicy memory p = TradingSessionGuard.SessionPolicy({
            mode: TradingSessionGuard.Mode.BOUNDED_EXECUTION,
            validAfter: uint64(block.timestamp),
            validUntil: validUntil,
            strategySigner: vm.envAddress("STRATEGY_SIGNER"),
            riskSigner: vm.envAddress("RISK_SIGNER"),
            strategyPolicyHash: vm.envBytes32("STRATEGY_POLICY_HASH"),
            maxBuyPerTradeQuoteRaw: vm.envOr("MAX_BUY_PER_TRADE", 50e6),
            maxSessionGrossBuyQuoteRaw: vm.envOr("MAX_SESSION_BUY", 200e6),
            maxUtcDayGrossBuyQuoteRaw: vm.envOr("MAX_DAY_BUY", 100e6),
            maxRiskInventoryRaw: vm.envOr("MAX_INVENTORY", 5000e18),
            maxSellPerTradeRiskRaw: vm.envOr("MAX_SELL_PER_TRADE", 5000e18),
            minTradeIntervalSec: uint32(vm.envOr("MIN_TRADE_INTERVAL_SEC", 60)),
            maxQuoteSlippageBps: uint16(vm.envOr("MAX_SLIPPAGE_BPS", 100)),
            maxQuoteAgeSec: uint32(vm.envOr("MAX_QUOTE_AGE_SEC", 30)),
            maxIntentTtlSec: uint32(vm.envOr("MAX_INTENT_TTL_SEC", 60)),
            exitMaxPerTradeRiskRaw: vm.envOr("EXIT_MAX_PER_TRADE", 5000e18),
            exitMinIntervalSec: uint32(vm.envOr("EXIT_MIN_INTERVAL_SEC", 10)),
            exitValidUntil: validUntil + uint64(vm.envOr("EXIT_EXTRA_HOURS", 24) * 1 hours)
        });

        vm.startBroadcast();
        if (vm.envOr("SKIP_TRANSFER", 0) == 0) {
            if (quoteAllocation != 0) require(IERC20Like(USDT).transfer(address(guard), quoteAllocation), "USDT transfer");
            if (riskAllocation != 0) require(IERC20Like(WHSK).transfer(address(guard), riskAllocation), "WHSK transfer");
        }
        guard.startSession(p, quoteAllocation, riskAllocation);
        vm.stopBroadcast();
    }
}
