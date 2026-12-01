// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {EvidenceAnchor} from "../src/EvidenceAnchor.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
}

interface IConsole {
    function log(string memory p0, address p1) external view;
}

/// @notice Deploys EvidenceAnchor. The broadcaster is chosen on the command line (`--account <name>`); no key is read here.
contract DeployAnchor {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    IConsole private constant console = IConsole(address(uint160(0x000000000000000000636F6e736F6c652e6c6f67)));

    function run() external returns (address anchor) {
        vm.startBroadcast();
        anchor = address(new EvidenceAnchor());
        vm.stopBroadcast();
        console.log("EvidenceAnchor deployed at", anchor);
    }
}
