// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BasisVault} from "../src/BasisVault.sol";
import {MockERC20} from "./Mocks.sol";

interface VmV {
    function prank(address) external;
    function expectRevert(bytes4) external;
    function warp(uint256) external;
}

contract BasisVaultTest {
    VmV constant vm = VmV(address(uint160(uint256(keccak256("hevm cheat code")))));

    MockERC20 usdt;
    BasisVault vault;

    address feeSink = address(0xFEE);
    address strategy = address(0x571A);

    function setUp() public {
        usdt = new MockERC20("Tether USD", "USDT", 6);
        vault = new BasisVault(address(usdt), address(this), address(this), feeSink);
        vault.setRoles(address(this), address(this), feeSink, strategy);
        vault.setUpdateBounds(2000, 60); // 20% max move, one report per minute
        usdt.mint(address(this), 10_000e6);
        usdt.approve(address(vault), type(uint256).max);
        vm.warp(1_000_000);
    }

    /* ------------------------------------------------------------- deposits */

    function testDepositMintsSharesOneToOne() public {
        uint256 shares = vault.deposit(100e6);
        assertEqU(shares, 1e20, "shares");
        assertEqU(vault.navPerShare(), 1e18, "nav");
        assertEqU(vault.totalAssets(), 100e6, "assets");
        assertEqU(vault.balanceOf(address(this)), 1e20, "balance");
    }

    function testDepositBelowMinimumReverts() public {
        vm.expectRevert(BasisVault.BelowMinimum.selector);
        vault.deposit(0.5e6);
    }

    function testDepositCapEnforced() public {
        vault.setCaps(50e6, 1e6);
        vm.expectRevert(BasisVault.CapExceeded.selector);
        vault.deposit(100e6);
    }

    /* ------------------------------------------------------------ NAV + fee */

    function testReportNavChargesPerformanceFee() public {
        vault.deposit(100e6);
        vault.allocate(100e6);
        vm.warp(block.timestamp + 61);

        vault.reportNav(110e6); // +10% of assets

        // 10 USDT profit, 20% fee = 2 USDT of shares at the new NAV.
        uint256 feeShares = vault.balanceOf(feeSink);
        require(feeShares > 0, "no fee shares");
        uint256 feeValue = vault.assetsForShares(feeShares);
        require(feeValue >= 1.99e6 && feeValue <= 2.01e6, "fee is not ~2 USDT");
        require(vault.highWaterMark() > 1e18, "hwm not raised");
    }

    function testReportNavRejectsLargeJump() public {
        vault.deposit(100e6);
        vault.allocate(100e6);
        vault.setUpdateBounds(200, 60); // 2%
        vm.warp(block.timestamp + 61);

        vm.expectRevert(BasisVault.UpdateDeltaTooLarge.selector);
        vault.reportNav(110e6);
    }

    function testReportNavRejectsFrequentUpdate() public {
        vault.deposit(100e6);
        vault.allocate(100e6);
        vm.warp(block.timestamp + 61);
        vault.reportNav(101e6);

        vm.expectRevert(BasisVault.UpdateTooFrequent.selector);
        vault.reportNav(102e6);
    }

    function testOnlyOperatorReportsNav() public {
        vault.deposit(100e6);
        vault.allocate(100e6);
        vm.warp(block.timestamp + 61);
        vm.prank(address(0xBAD));
        vm.expectRevert(BasisVault.NotOperator.selector);
        vault.reportNav(105e6);
    }

    /* ------------------------------------------------------------ strategy */

    function testAllocateMovesIdleToStrategy() public {
        vault.deposit(100e6);
        vault.allocate(60e6);
        assertEqU(vault.idleAssets(), 40e6, "idle");
        assertEqU(vault.strategyAssets(), 60e6, "strategy");
        assertEqU(vault.totalAssets(), 100e6, "total unchanged");
    }

    function testRecallBooksReturnedCapital() public {
        vault.deposit(100e6);
        vault.allocate(60e6);
        usdt.mint(address(vault), 20e6); // strategy sends funds back
        vault.recall(20e6);
        assertEqU(vault.strategyAssets(), 40e6, "strategy");
        assertEqU(vault.idleAssets(), 60e6, "idle");
    }

    /* -------------------------------------------------------------- exits */

    function testInstantWithdrawChargesHalfPercent() public {
        vault.deposit(100e6);
        uint256 half = vault.balanceOf(address(this)) / 2;
        uint256 paid = vault.withdraw(half);
        assertEqU(paid, 49.75e6, "paid after 0.5% fee");
        assertEqU(vault.totalAssets(), 50e6, "remaining assets");
    }

    function testEpochWithdrawalAndClaim() public {
        vault.deposit(100e6);
        uint256 half = vault.balanceOf(address(this)) / 2;
        vault.requestWithdrawal(half);
        assertEqU(vault.pendingLiabilities(), 50e6, "liability");

        vm.warp(block.timestamp + 3601);
        vault.settleEpoch();

        uint256 paid = vault.claim();
        assertEqU(paid, 49.75e6, "claim after fee");
        assertEqU(vault.pendingLiabilities(), 0, "cleared");
    }

    function testShortfallHaircutsClaims() public {
        vault.deposit(100e6);
        vault.requestWithdrawal(vault.balanceOf(address(this)));
        vault.allocate(0); // nothing deployed yet
        vault.allocate(100e6);
        vm.warp(block.timestamp + 61);
        vault.reportNav(80e6); // operator reports a 20% loss
        usdt.mint(address(vault), 80e6); // strategy returns what is left
        vault.recall(80e6);

        vm.warp(block.timestamp + 3601);
        vault.settleEpoch();

        uint256 index = vault.shortfallIndexWad();
        require(index < 1e18, "index should be haircut");
        uint256 paid = vault.claim();
        // 100 requested, 80 available -> 80 gross, 0.5% fee
        assertEqU(paid, 79.6e6, "haircut claim");
    }

    function testCannotClaimBeforeSettlement() public {
        vault.deposit(100e6);
        vault.requestWithdrawal(1e20);
        vm.expectRevert(BasisVault.EpochNotSettled.selector);
        vault.claim();
    }

    function testSharesAreNotTransferable() public {
        vault.deposit(100e6);
        vm.expectRevert(BasisVault.TransferDisabled.selector);
        vault.transfer(address(0xBEEF), 1e18);
    }

    /* ------------------------------------------------------------ helpers */

    function assertEqU(uint256 a, uint256 b, string memory what) internal pure {
        require(a == b, what);
    }
}
