// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {TradingSessionGuard} from "../src/TradingSessionGuard.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @notice Deploys a PAUSED TradingSessionGuard bound to the verified HSKSwap WHSK/USDT pool (fee 3000)
///         on HSK Chain (chain ID 177).
/// @dev The constructor re-checks every address on chain (router -> factory, router WETH9 == WHSK, pool
///      membership, fee, decimals), so a wrong address reverts instead of producing a Guard bound to the
///      wrong venue. This script never reads a private key: pick how to sign on the command line
///      (`--account <keystore>`, `--ledger`, ...). See docs/DEPLOY_RUNBOOK.md.
///
///        OWNER_ADDRESS=0x... forge script script/DeployGuard.s.sol:DeployGuard \
///          --rpc-url https://mainnet.hsk.xyz --account <keystore> --broadcast
contract DeployGuard {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    address internal constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address internal constant ROUTER = 0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3;
    address internal constant FACTORY = 0x972cA9D1662F5e029cD18327D29026532E84c742;
    address internal constant POOL = 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC;
    uint24 internal constant FEE = 3000;

    function run() external returns (address guard) {
        address owner = vm.envAddress("OWNER_ADDRESS");
        vm.startBroadcast();
        guard = address(new TradingSessionGuard(owner, WHSK, USDT, ROUTER, FACTORY, POOL, FEE));
        vm.stopBroadcast();
    }
}
