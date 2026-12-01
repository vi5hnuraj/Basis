// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BasisSession} from "../src/BasisSession.sol";
import {MockERC20, MockV3Factory, MockV3Pool, MockV3Router} from "./Mocks.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes4) external;
    function warp(uint256) external;
}

contract BasisSessionTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    MockERC20 usdt;
    MockERC20 whsk;
    MockV3Factory factory;
    MockV3Pool pool;
    MockV3Router router;
    BasisSession session;

    address agent = address(0xA11CE);

    uint256 constant FAIR = 9e16; // 0.09 quote per risk
    uint256 constant POOL = 8e16; // pool sits at 0.08, so the basis is ~1250 bps

    function setUp() public {
        usdt = new MockERC20("Tether USD", "USDT", 6);
        whsk = new MockERC20("Wrapped HSK", "WHSK", 18);

        factory = new MockV3Factory();
        router = new MockV3Router(address(factory), address(whsk));
        pool = new MockV3Pool(address(whsk), address(usdt), 3000);
        factory.setPool(address(whsk), address(usdt), 3000, address(pool));

        usdt.mint(address(router), 1_000_000e6);
        whsk.mint(address(router), 12_500_000e18);

        session = new BasisSession(address(usdt), address(whsk), address(router), address(factory), 3000);
        session.setAgent(agent);
        _policy(2e6, 100, 5000, 0, 20000, 0);

        usdt.mint(address(this), 100e6);
        usdt.approve(address(session), type(uint256).max);
        session.depositQuote(100e6);
        session.startSession();
    }

    /* ------------------------------------------------------------ helpers */

    function _policy(
        uint256 maxTrade,
        uint16 minEdge,
        uint16 maxDd,
        uint16 dailyLoss,
        uint16 maxDev,
        uint32 cooldown
    ) internal {
        session.setPolicy(
            BasisSession.Policy({
                maxTradeQuoteRaw: maxTrade,
                minEdgeBps: minEdge,
                maxDrawdownBps: maxDd,
                dailyLossLimitBps: dailyLoss,
                maxBasisBps: 5000,
                stopBps: 120,
                exitSlippageBps: 100,
                maxFairDeviationBps: maxDev,
                cooldownSec: cooldown,
                fairMaxAgeSec: 60,
                validUntil: uint64(block.timestamp + 7 days)
            })
        );
    }

    function expectedOut(uint256 amountIn) internal view returns (uint256) {
        return router.quoteOut(address(usdt), address(whsk), amountIn);
    }

    function swearP(uint256 predictedBps, uint256 fair, uint256 pool, uint256 ttl) internal returns (uint256) {
        vm.prank(agent);
        return session.swear(BasisSession.Direction.BUY, predictedBps, fair, pool, block.timestamp, ttl);
    }

    function swear(uint256 predictedBps, uint256 fair, uint256 ttl) internal returns (uint256) {
        return swearP(predictedBps, fair, POOL, ttl);
    }

    function buy(uint256 noteId, uint256 amountIn, uint256 minOut, uint256 fair) internal returns (uint256) {
        vm.prank(agent);
        return session.execute(noteId, BasisSession.Direction.BUY, amountIn, minOut, fair, block.timestamp);
    }

    function minOutFor(uint256 amountIn) internal view returns (uint256) {
        return (expectedOut(amountIn) * 99) / 100;
    }

    function assertEqU(uint256 a, uint256 b, string memory what) internal pure {
        require(a == b, what);
    }

    function assertBytes32(bytes32 a, bytes32 b, string memory what) internal pure {
        require(a == b, what);
    }

    /* -------------------------------------------------------------- tests */

    function testBuyFillsAndHonoursPrediction() public {
        uint256 note = swear(1000, FAIR, 300);
        uint256 out = minOutFor(2e6);
        uint256 filled = buy(note, 2e6, out, FAIR);

        require(filled >= out, "filled below floor");
        assertEqU(session.tradeCount(), 1, "trade count");
        require(session.hitCount() == 1, "prediction should be graded a hit");
        require(session.sizeBps() == 10000, "size untouched on a hit");
        require(session.lastRealizedBps() > 1000, "realised edge");
    }

    function testOverswornPredictionThrottlesSize() public {
        uint256 note = swear(4000, FAIR, 300); // claim far more edge than the pool gives
        buy(note, 2e6, minOutFor(2e6), FAIR);

        require(session.missCount() == 1, "should be a miss");
        assertEqU(session.sizeBps(), 5000, "size halved");
        assertEqU(session.effectiveMaxTradeQuoteRaw(), 1e6, "effective cap halved");
    }

    function testHitAfterMissRestoresSize() public {
        uint256 missNote = swear(4000, FAIR, 300);
        buy(missNote, 2e6, minOutFor(2e6), FAIR);
        require(session.sizeBps() == 5000, "throttled first");

        uint256 hitNote = swear(1000, FAIR, 300);
        buy(hitNote, 1e6, minOutFor(1e6), FAIR);
        assertEqU(session.sizeBps(), 6250, "size grows back by a quarter");
    }

    function testThrottledAgentCannotExceedReducedCap() public {
        uint256 missNote = swear(4000, FAIR, 300);
        buy(missNote, 2e6, minOutFor(2e6), FAIR);

        uint256 note = swear(1000, FAIR, 300);
        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.SizeExceeded.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp);
    }

    function testNoteCannotBeReused() public {
        uint256 note = swear(1000, FAIR, 300);
        buy(note, 2e6, minOutFor(2e6), FAIR);

        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.NoteAlreadySettled.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp);
    }

    function testExpiredNoteRefused() public {
        uint256 note = swear(1000, FAIR, 1);
        vm.warp(block.timestamp + 5);

        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.NoteExpired.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp);
    }

    function testNotePriceMismatchRefused() public {
        uint256 note = swear(1000, FAIR, 300);
        uint256 otherFair = 9.01e16;

        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.NoteMismatch.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, otherFair, block.timestamp);
    }

    function testSwearRequiresAgent() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(BasisSession.NotAgent.selector);
        session.swear(BasisSession.Direction.BUY, 1000, FAIR, POOL, block.timestamp, 300);
    }

    function testRevertsWhenFloorDoesNotBeatFairPrice() public {
        uint256 note = swear(1000, FAIR, 300);
        uint256 tooLow = (expectedOut(2e6) * 70) / 100;

        vm.prank(agent);
        vm.expectRevert(BasisSession.EdgeTooSmall.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, tooLow, FAIR, block.timestamp);
    }

    function testRevertsWhenTradeIsTooLarge() public {
        uint256 note = swear(1000, FAIR, 300);
        vm.prank(agent);
        vm.expectRevert(BasisSession.SizeExceeded.selector);
        session.execute(note, BasisSession.Direction.BUY, 3e6, 1, FAIR, block.timestamp);
    }

    function testRevertsOnStaleFairPrice() public {
        vm.warp(100_000);
        uint256 note = swear(1000, FAIR, 300);
        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.StaleFairPrice.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp - 3600);
    }

    function testRevertsOnFairPriceJump() public {
        _policy(2e6, 100, 5000, 0, 100, 0); // 1% max move
        uint256 first = swear(1000, FAIR, 300);
        buy(first, 2e6, minOutFor(2e6), FAIR);

        uint256 second = swear(1000, 12e16, 300);
        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.FairPriceDeviation.selector);
        session.execute(second, BasisSession.Direction.BUY, 2e6, mo, 12e16, block.timestamp);
    }

    function testRevertsDuringCooldown() public {
        _policy(2e6, 100, 5000, 0, 20000, 60);
        uint256 first = swear(1000, FAIR, 300);
        buy(first, 2e6, minOutFor(2e6), FAIR);

        uint256 second = swear(1000, FAIR, 300);
        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.Cooldown.selector);
        session.execute(second, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp);
    }

    function testOnlyAgentCanExecute() public {
        uint256 note = swear(1000, FAIR, 300);
        uint256 mo = minOutFor(2e6);
        vm.prank(address(0xBAD));
        vm.expectRevert(BasisSession.NotAgent.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp);
    }

    function testHaltStopsTrading() public {
        uint256 note = swear(1000, FAIR, 300);
        session.halt();

        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.SessionClosed.selector);
        session.execute(note, BasisSession.Direction.BUY, 2e6, mo, FAIR, block.timestamp);
    }

    function testDailyLossLocksTrade() public {
        _policy(2e6, 100, 5000, 100, 20000, 0); // stop for the day at 1% loss
        session.startSession();

        uint256 first = swear(1000, FAIR, 300);
        buy(first, 2e6, minOutFor(2e6), FAIR);

        // Fair price collapses: inventory held is worth far less than yesterday.
        vm.warp(block.timestamp + 5);
        session.pokeDayLock(1e16);
        require(session.dayLocked(), "day should be locked");

        uint256 second = swearP(1000, 1e16, 1e16, 300);
        uint256 mo = minOutFor(2e6);
        vm.prank(agent);
        vm.expectRevert(BasisSession.SessionClosed.selector);
        session.execute(second, BasisSession.Direction.BUY, 2e6, mo, 1e16, block.timestamp);
    }

    function testBasisOutOfBandRefused() public {
        // 1% band: a 12.5% basis is not a trading opportunity, it is a bad feed.
        session.setPolicy(
            BasisSession.Policy({
                maxTradeQuoteRaw: 2e6,
                minEdgeBps: 100,
                maxDrawdownBps: 5000,
                dailyLossLimitBps: 0,
                maxBasisBps: 100,
                stopBps: 120,
                exitSlippageBps: 100,
                maxFairDeviationBps: 20000,
                cooldownSec: 0,
                fairMaxAgeSec: 60,
                validUntil: uint64(block.timestamp + 7 days)
            })
        );

        vm.prank(agent);
        vm.expectRevert(BasisSession.BasisOutOfBand.selector);
        session.swear(BasisSession.Direction.BUY, 1000, FAIR, POOL, block.timestamp, 300);
    }

    function testPermissionlessStopSellsInventory() public {
        // Wide stop slippage so the mock router (which still quotes 0.08) can fill.
        session.setPolicy(
            BasisSession.Policy({
                maxTradeQuoteRaw: 2e6,
                minEdgeBps: 100,
                maxDrawdownBps: 5000,
                dailyLossLimitBps: 0,
                maxBasisBps: 5000,
                stopBps: 120,
                exitSlippageBps: 2000,
                maxFairDeviationBps: 20000,
                cooldownSec: 0,
                fairMaxAgeSec: 60,
                validUntil: uint64(block.timestamp + 7 days)
            })
        );

        uint256 note = swear(1000, FAIR, 300);
        buy(note, 2e6, minOutFor(2e6), FAIR);
        require(whsk.balanceOf(address(session)) > 0, "should hold inventory");

        // Pool crashes 45% under the last fair price.
        pool.setPrice(5e16);

        // Anyone at all can pull the stop.
        vm.prank(address(0xBEEF));
        uint256 quoteOut = session.emergencyExit();

        require(quoteOut > 0, "stop should sell");
        assertEqU(whsk.balanceOf(address(session)), 0, "inventory cleared");
        require(session.halted(), "session should halt after a stop");
    }

    function testStopNotTriggeredWhenPriceHolds() public {
        uint256 note = swear(1000, FAIR, 300);
        buy(note, 2e6, minOutFor(2e6), FAIR);
        pool.setPrice(9e16); // at fair, not below the stop

        vm.prank(address(0xBEEF));
        vm.expectRevert(BasisSession.StopNotTriggered.selector);
        session.emergencyExit();
    }

    function testReceiptChainLinksEverySettlement() public {
        uint256 first = swear(1000, FAIR, 300);
        buy(first, 2e6, minOutFor(2e6), FAIR);
        bytes32 head1 = session.receiptHead();
        require(head1 != bytes32(0), "receipt missing");
        assertBytes32(session.receipt(first), head1, "first receipt is the head");

        uint256 second = swear(1000, FAIR, 300);
        buy(second, 1e6, minOutFor(1e6), FAIR);
        bytes32 head2 = session.receiptHead();
        require(head2 != head1, "head should advance");
        assertBytes32(session.receipt(second), head2, "second receipt is the head");
    }

    function testOwnerOnlyPolicy() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(BasisSession.NotOwner.selector);
        _policy(2e6, 1, 100, 0, 100, 0);
    }
}
