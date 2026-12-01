// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {EvidenceAnchor} from "../src/EvidenceAnchor.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes calldata) external;
    function expectEmit(bool, bool, bool, bool) external;
}

contract EvidenceAnchorTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    event Committed(address indexed committer, uint64 indexed seq, bytes32 head, bytes32 prevHead);
    event GasUsed(uint256 first, uint256 later);

    EvidenceAnchor internal anchor;
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);

    function setUp() public {
        anchor = new EvidenceAnchor();
    }

    function testFirstCommitStoresAndEmits() public {
        vm.expectEmit(true, true, false, true);
        emit Committed(ALICE, 7, bytes32(uint256(1)), bytes32(0));
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(1)), 7);
        (bytes32 head, uint64 seq) = anchor.latest(ALICE);
        require(head == bytes32(uint256(1)) && seq == 7, "stored");
    }

    function testNeverCommittedIsZero() public view {
        (bytes32 head, uint64 seq) = anchor.latest(ALICE);
        require(head == bytes32(0) && seq == 0, "empty");
    }

    function testFirstCommitAcceptsSeqZero() public {
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(1)), 0);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(EvidenceAnchor.SeqNotIncreasing.selector, uint64(0), uint64(0)));
        anchor.commit(bytes32(uint256(2)), 0);
    }

    function testEqualSeqReverts() public {
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(1)), 5);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(EvidenceAnchor.SeqNotIncreasing.selector, uint64(5), uint64(5)));
        anchor.commit(bytes32(uint256(2)), 5);
    }

    function testLowerSeqReverts() public {
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(1)), 5);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(EvidenceAnchor.SeqNotIncreasing.selector, uint64(5), uint64(4)));
        anchor.commit(bytes32(uint256(2)), 4);
    }

    function testZeroHeadReverts() public {
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(EvidenceAnchor.ZeroHead.selector));
        anchor.commit(bytes32(0), 1);
    }

    function testCommittersAreIsolated() public {
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(1)), 100);
        // Bob may start at a lower seq: another committer's history does not constrain him.
        vm.expectEmit(true, true, false, true);
        emit Committed(BOB, 3, bytes32(uint256(9)), bytes32(0));
        vm.prank(BOB);
        anchor.commit(bytes32(uint256(9)), 3);
        (bytes32 ah, uint64 aSeq) = anchor.latest(ALICE);
        (bytes32 bh, uint64 bSeq) = anchor.latest(BOB);
        require(ah == bytes32(uint256(1)) && aSeq == 100, "alice");
        require(bh == bytes32(uint256(9)) && bSeq == 3, "bob");
    }

    function testPrevHeadLinksAcrossCommits() public {
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(1)), 1);
        vm.expectEmit(true, true, false, true);
        emit Committed(ALICE, 2, bytes32(uint256(2)), bytes32(uint256(1)));
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(2)), 2);
        vm.expectEmit(true, true, false, true);
        emit Committed(ALICE, 10, bytes32(uint256(3)), bytes32(uint256(2)));
        vm.prank(ALICE);
        anchor.commit(bytes32(uint256(3)), 10);
    }

    function testFuzzIncreasingSeqs(uint64 first, uint16[5] calldata steps, bytes32 seed) public {
        uint64 seq = first;
        bytes32 head = keccak256(abi.encode(seed, uint256(0)));
        vm.prank(ALICE);
        anchor.commit(head, seq);
        for (uint256 i = 0; i < steps.length; i++) {
            uint64 step = uint64(steps[i]) + 1;
            if (seq > type(uint64).max - step) return;
            seq += step;
            head = keccak256(abi.encode(seed, i + 1));
            vm.prank(ALICE);
            anchor.commit(head, seq);
            (bytes32 h, uint64 s) = anchor.latest(ALICE);
            require(h == head && s == seq, "latest");
        }
    }

    /// Read the numbers with `forge test --match-test testGas -vv --gas-report`.
    function testGasFirstAndLaterCommit() public {
        vm.prank(ALICE);
        uint256 g0 = gasleft();
        anchor.commit(bytes32(uint256(1)), 1);
        uint256 first = g0 - gasleft();
        vm.prank(ALICE);
        g0 = gasleft();
        anchor.commit(bytes32(uint256(2)), 2);
        uint256 later = g0 - gasleft();
        require(first > 0 && later > 0 && later < first, "gas");
        emit GasUsed(first, later);
    }
}
