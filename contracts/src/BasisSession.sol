// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

interface IV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function slot0()
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint16 a, uint16 b, uint16 c, uint8 d, bool e);
}

/// @notice HSKSwap SwapRouter02 on HSK Chain mainnet.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function factory() external view returns (address);
    function WETH9() external view returns (address);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @title BASIS session
/// @notice Bounded execution for one strategy. Before a swap the agent swears a
///         prediction (direction, expected edge, reference price, expiry) which
///         is hashed and stored on-chain; after the fill the realised edge is
///         compared with it. A miss halves the session's size budget, a hit
///         earns it back. Size, daily loss, cooldown, drawdown and expiry are
///         enforced here, not in a prompt.
/// @dev A prediction is committed before the swap exists and graded after it,
///      so the record — not the agent's narration — sets the next size budget.
///      The fair price is an agent input, bounded by staleness and per-update
///      deviation.
contract BasisSession {
    enum Direction {
        BUY, // quote -> risk
        SELL // risk -> quote
    }

    struct Policy {
        uint256 maxTradeQuoteRaw; // per-trade notional cap, quote units
        uint16 minEdgeBps; // required edge over fair value, after costs
        uint16 maxDrawdownBps; // halt threshold against session start equity
        uint16 dailyLossLimitBps; // stop for the UTC day at this loss
        uint16 maxBasisBps; // refuse a fair price this far from the pool
        uint16 stopBps; // permissionless stop: pool this far below fair
        uint16 exitSlippageBps; // floor used by the stop itself
        uint16 maxFairDeviationBps; // max move allowed between fair prices
        uint32 cooldownSec; // minimum gap between trades
        uint32 fairMaxAgeSec; // max age of the supplied fair price
        uint64 validUntil; // session expiry
    }

    /// @notice A sworn pre-trade claim. Stored by hash, so the agent cannot
    ///         rewrite history after the pool moves.
    struct Prediction {
        Direction direction;
        uint256 predictedBps;
        uint256 fairPrice;
        uint256 poolPrice;
        uint256 observedAt;
        uint256 expiresAt;
    }

    struct Check {
        uint256 notional;
        uint256 edgeBps;
    }

    IERC20 public immutable quoteToken; // e.g. USDT, 6 decimals
    IERC20 public immutable riskToken; // e.g. WHSK, 18 decimals
    ISwapRouter02 public immutable router;
    address public immutable factory;
    address public immutable pool;
    uint24 public immutable poolFee;
    uint8 public immutable quoteDecimals;
    uint8 public immutable riskDecimals;

    address public owner;
    address public agent;
    Policy public policy;

    bool public paused;
    bool public halted;
    uint256 public lastTradeAt;
    uint256 public lastFairPrice; // quote per risk, 1e18 scaled
    uint256 public lastFairAt;

    uint256 public startEquityQuoteRaw;
    uint256 public peakEquityQuoteRaw;
    uint256 public tradeCount;

    // sworn predictions
    uint256 public noteCount;
    mapping(uint256 => Prediction) public predictions; // noteId => note
    mapping(uint256 => bool) public settled;
    mapping(uint256 => bytes32) public noteHash; // keccak of the sworn claim

    // grading and throttling
    uint16 public sizeBps = 10000; // share of the policy cap the agent may use
    uint16 public constant MIN_SIZE_BPS = 1000; // never below 10% of policy
    uint16 public constant MAX_SIZE_BPS = 10000;
    uint16 public constant SWEAR_TOLERANCE_BPS = 10; // a 10 bps miss is noise
    uint256 public hitCount;
    uint256 public missCount;
    int256 public lastPredictedBps;
    int256 public lastRealizedBps;

    // daily loss
    uint256 public dayStartEquityQuoteRaw;
    uint256 public currentDay;
    bool public dayLocked;

    /// @notice Tamper-evident trail: every settled note links to the one before it.
    bytes32 public receiptHead;
    mapping(uint256 => bytes32) public receipt;

    event PolicySet(Policy policy);
    event AgentSet(address indexed agent);
    event SessionStarted(uint256 equityQuoteRaw, uint64 validUntil);
    event PredictionSworn(uint256 indexed noteId, bytes32 noteHash, Direction direction, uint256 predictedBps);
    event PredictionSettled(uint256 indexed noteId, int256 realisedBps, bool missed, uint16 newSizeBps);
    event TradeExecuted(
        Direction indexed direction,
        uint256 amountInRaw,
        uint256 amountOutRaw,
        uint256 fairPrice,
        uint256 edgeBps,
        uint256 equityAfterQuoteRaw
    );
    event Throttled(uint16 oldSizeBps, uint16 newSizeBps, int256 predictedBps, int256 realisedBps);
    event SizeRestored(uint16 oldSizeBps, uint16 newSizeBps);
    event DayLocked(uint256 day, uint256 equityQuoteRaw, uint256 limitQuoteRaw);
    event ReceiptChained(uint256 indexed noteId, bytes32 receiptHash, bytes32 previousHead);
    event StopExecuted(uint256 poolPrice, uint256 fairPrice, uint256 riskSold, uint256 quoteOut, address indexed caller);
    event Halted(uint256 equityQuoteRaw, uint256 floorQuoteRaw);
    event Paused(bool paused);
    event Deposited(address indexed token, uint256 amountRaw);
    event Withdrawn(address indexed token, uint256 amountRaw);

    error NotOwner();
    error NotAgent();
    error InvalidConfig();
    error SessionClosed();
    error StaleFairPrice();
    error FairPriceDeviation();
    error SizeExceeded();
    error Cooldown();
    error EdgeTooSmall();
    error SlippageExceeded();
    error DrawdownBreached();
    error DailyLossReached();
    error TransferFailed();
    error BasisOutOfBand();
    error StopNotTriggered();
    error NothingToSell();
    error UnknownNote();
    error NoteAlreadySettled();
    error NoteExpired();
    error NoteMismatch();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param quote USDT (6 decimals)
    /// @param risk WHSK (18 decimals)
    /// @param swapRouter HSKSwap SwapRouter02
    /// @param factoryV3 HSKSwap V3 factory (must be the router's own factory)
    /// @param feeTier pool fee tier, 3000 for the live WHSK/USDT pool
    constructor(address quote, address risk, address swapRouter, address factoryV3, uint24 feeTier) {
        if (
            quote == address(0) || risk == address(0) || swapRouter == address(0) || factoryV3 == address(0)
                || quote == risk
        ) revert InvalidConfig();
        quoteDecimals = IERC20(quote).decimals();
        riskDecimals = IERC20(risk).decimals();
        if (riskDecimals < quoteDecimals) revert InvalidConfig();

        // Pin the venue: a swapped router or factory would move execution to a
        // pool the policy was never reviewed against.
        if (ISwapRouter02(swapRouter).factory() != factoryV3) revert InvalidConfig();
        if (ISwapRouter02(swapRouter).WETH9() != risk) revert InvalidConfig();
        address p = IV3Factory(factoryV3).getPool(risk, quote, feeTier);
        if (p == address(0)) revert InvalidConfig();
        address t0 = IV3Pool(p).token0();
        address t1 = IV3Pool(p).token1();
        if (!((t0 == risk && t1 == quote) || (t0 == quote && t1 == risk))) revert InvalidConfig();
        if (IV3Pool(p).fee() != feeTier) revert InvalidConfig();

        quoteToken = IERC20(quote);
        riskToken = IERC20(risk);
        router = ISwapRouter02(swapRouter);
        factory = factoryV3;
        pool = p;
        poolFee = feeTier;
        owner = msg.sender;
    }

    /* ------------------------------------------------------------- admin */

    function setPolicy(Policy calldata p) external onlyOwner {
        if (
            p.maxTradeQuoteRaw == 0 || p.maxFairDeviationBps == 0 || p.fairMaxAgeSec == 0
                ||             p.maxDrawdownBps == 0 || p.maxDrawdownBps > 5000 || p.dailyLossLimitBps > 5000
                || p.maxBasisBps == 0 || p.maxBasisBps > 5000 || p.stopBps > 5000
                || p.exitSlippageBps > 3000 || p.minEdgeBps > 2000
        ) revert InvalidConfig();
        policy = p;
        emit PolicySet(p);
    }

    function setAgent(address a) external onlyOwner {
        if (a == address(0)) revert InvalidConfig();
        agent = a;
        emit AgentSet(a);
    }

    function startSession() external onlyOwner {
        if (policy.maxTradeQuoteRaw == 0) revert InvalidConfig();
        if (policy.validUntil <= block.timestamp) revert InvalidConfig();
        paused = false;
        halted = false;
        tradeCount = 0;
        lastTradeAt = 0;
        sizeBps = MAX_SIZE_BPS;
        uint256 equity = equityQuoteRaw(lastFairPrice);
        startEquityQuoteRaw = equity;
        peakEquityQuoteRaw = equity;
        dayStartEquityQuoteRaw = equity;
        currentDay = block.timestamp / 1 days;
        dayLocked = false;
        emit SessionStarted(equity, policy.validUntil);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit Paused(p);
    }

    function halt() external {
        if (msg.sender != owner && msg.sender != agent) revert NotAgent();
        if (!halted) {
            halted = true;
            emit Halted(equityQuoteRaw(lastFairPrice), _drawdownFloor());
        }
    }

    /// @notice Persists the daily-loss lock without depending on a trade
    ///         succeeding, so the stop survives the reverting attempt itself.
    function pokeDayLock(uint256 fairPrice) external {
        if (dayLocked) return;
        if (policy.dailyLossLimitBps == 0 || dayStartEquityQuoteRaw == 0) revert InvalidConfig();
        uint256 equity = equityQuoteRaw(fairPrice);
        if (equity < _dailyFloor()) {
            dayLocked = true;
            emit DayLocked(currentDay, equity, _dailyFloor());
        }
    }

    /// @notice Owner can wipe a throttle without opening a new session.
    function resetSize() external onlyOwner {
        uint16 old = sizeBps;
        sizeBps = MAX_SIZE_BPS;
        emit SizeRestored(old, sizeBps);
    }

    function depositQuote(uint256 amount) external {
        _pull(quoteToken, amount);
    }

    function depositRisk(uint256 amount) external {
        _pull(riskToken, amount);
    }

    function withdrawQuote(uint256 amount) external onlyOwner {
        if (!paused) revert SessionClosed();
        _send(quoteToken, owner, amount);
    }

    function withdrawRisk(uint256 amount) external onlyOwner {
        if (!paused) revert SessionClosed();
        _send(riskToken, owner, amount);
    }

    /* ------------------------------------------------------------ pricing */

    function riskToQuote(uint256 riskRaw, uint256 fairPrice) public view returns (uint256) {
        if (fairPrice == 0) return 0;
        return (riskRaw * fairPrice) / 1e18 / (10 ** (riskDecimals - quoteDecimals));
    }

    function quoteToRisk(uint256 quoteRaw, uint256 fairPrice) public view returns (uint256) {
        if (fairPrice == 0) return 0;
        return (quoteRaw * 1e18 * (10 ** (riskDecimals - quoteDecimals))) / fairPrice;
    }

    /// @notice Live price of the risk asset from the pool itself.
    function poolPrice() public view returns (uint256 price) {
        (uint160 sqrtPriceX96,,,,,,) = IV3Pool(pool).slot0();
        if (sqrtPriceX96 == 0) return 0;
        uint256 ratio = (uint256(sqrtPriceX96) * uint256(sqrtPriceX96) * 1e18) >> 192;
        if (ratio == 0) return 0;
        uint256 adj = 10 ** (riskDecimals - quoteDecimals);
        if (IV3Pool(pool).token0() == address(riskToken)) {
            price = ratio * adj;
        } else {
            price = (1e36 * adj) / ratio;
        }
    }

    /// @notice Permissionless stop. Anyone can call it: when the pool falls
    ///         `stopBps` under the last fair price, the whole inventory is sold
    ///         through the same profit-floor path. The agent does not have to
    ///         be awake, online, or honest for the stop to happen.
    function emergencyExit() external returns (uint256 quoteOut) {
        Policy memory p = policy;
        if (paused) revert SessionClosed();
        if (p.stopBps == 0 || lastFairPrice == 0) revert InvalidConfig();

        uint256 pp = poolPrice();
        if (pp == 0) revert InvalidConfig();
        if (pp > (lastFairPrice * (10000 - p.stopBps)) / 10000) revert StopNotTriggered();

        uint256 riskBal = riskToken.balanceOf(address(this));
        if (riskBal == 0) revert NothingToSell();

        uint256 fairValue = riskToQuote(riskBal, lastFairPrice);
        uint256 floorOut = (fairValue * (10000 - p.exitSlippageBps)) / 10000;
        quoteOut = _swap(Direction.SELL, riskBal, floorOut);

        halted = true;
        emit StopExecuted(pp, lastFairPrice, riskBal, quoteOut, msg.sender);
    }

    function equityQuoteRaw(uint256 fairPrice) public view returns (uint256) {
        if (fairPrice == 0) return quoteToken.balanceOf(address(this));
        return quoteToken.balanceOf(address(this)) + riskToQuote(riskToken.balanceOf(address(this)), fairPrice);
    }

    function drawdownFloor() external view returns (uint256) {
        return _drawdownFloor();
    }

    /// @notice What the agent may actually risk right now, after throttling.
    function effectiveMaxTradeQuoteRaw() public view returns (uint256) {
        return (policy.maxTradeQuoteRaw * sizeBps) / 10000;
    }

    function score() external view returns (uint256 hits, uint256 misses, uint16 size) {
        return (hitCount, missCount, sizeBps);
    }

    function _drawdownFloor() internal view returns (uint256) {
        return (startEquityQuoteRaw * (10000 - policy.maxDrawdownBps)) / 10000;
    }

    function _dailyFloor() internal view returns (uint256) {
        return (dayStartEquityQuoteRaw * (10000 - policy.dailyLossLimitBps)) / 10000;
    }

    /* ------------------------------------------------- sworn predictions */

    /// @notice Record what the agent claims will happen, before it happens.
    ///         The claim is hashed and emitted so it can never be edited later.
    function swear(
        Direction direction,
        uint256 predictedBps,
        uint256 fairPrice,
        uint256 poolPrice,
        uint256 observedAt,
        uint256 ttlSec
    ) external returns (uint256 noteId) {
        if (msg.sender != agent) revert NotAgent();
        if (
            fairPrice == 0 || poolPrice == 0 || predictedBps == 0 || predictedBps > 5000 || ttlSec == 0
                || ttlSec > 3600
        ) revert InvalidConfig();
        if (observedAt > block.timestamp || block.timestamp - observedAt > policy.fairMaxAgeSec) {
            revert StaleFairPrice();
        }
        if (predictedBps < policy.minEdgeBps) revert EdgeTooSmall();

        // Band check: a fair price this far from the pool is not a basis, it is
        // a bad input or a broken venue. Refuse before anything is signed.
        _checkBand(poolPrice, fairPrice);

        noteId = ++noteCount;
        predictions[noteId] = Prediction({
            direction: direction,
            predictedBps: predictedBps,
            fairPrice: fairPrice,
            poolPrice: poolPrice,
            observedAt: observedAt,
            expiresAt: block.timestamp + ttlSec
        });
        bytes32 h = keccak256(
            abi.encode(noteId, direction, predictedBps, fairPrice, poolPrice, observedAt, block.timestamp + ttlSec)
        );
        noteHash[noteId] = h;
        emit PredictionSworn(noteId, h, direction, predictedBps);
    }

    function _checkBand(uint256 poolPrice, uint256 fairPrice) internal view {
        uint256 diff = fairPrice > poolPrice ? fairPrice - poolPrice : poolPrice - fairPrice;
        if ((diff * 10000) / poolPrice > policy.maxBasisBps) revert BasisOutOfBand();
    }

    /* ---------------------------------------------------------- execution */

    /// @notice Executes one leg against a sworn prediction. `minOutRaw` is the
    ///         profit floor: the router reverts if the pool cannot deliver it,
    ///         and this contract independently requires the output to beat fair
    ///         value by `minEdgeBps`.
    function execute(
        uint256 noteId,
        Direction direction,
        uint256 amountInRaw,
        uint256 minOutRaw,
        uint256 fairPrice,
        uint256 fairObservedAt
    ) external returns (uint256 amountOutRaw) {
        if (msg.sender != agent) revert NotAgent();
        Policy memory p = policy;
        if (paused || halted || dayLocked) revert SessionClosed();
        if (block.timestamp > p.validUntil) revert SessionClosed();

        _checkReference(p, fairPrice, fairObservedAt);
        _checkNote(noteId, direction, fairPrice);

        // Daily loss lock: measured against the equity at the start of the day.
        uint256 equityBefore = equityQuoteRaw(fairPrice);
        if (block.timestamp / 1 days != currentDay) {
            currentDay = block.timestamp / 1 days;
            dayStartEquityQuoteRaw = equityBefore;
            dayLocked = false;
        }
        if (p.dailyLossLimitBps != 0 && equityBefore < _dailyFloor()) {
            dayLocked = true;
            emit DayLocked(currentDay, equityBefore, _dailyFloor());
            revert DailyLossReached();
        }
        if (startEquityQuoteRaw != 0 && equityBefore < _drawdownFloor()) {
            halted = true;
            emit Halted(equityBefore, _drawdownFloor());
            revert DrawdownBreached();
        }

        Check memory c = _checkTrade(p, direction, amountInRaw, minOutRaw, fairPrice);

        settled[noteId] = true;
        lastFairPrice = fairPrice;
        lastFairAt = block.timestamp;
        lastTradeAt = block.timestamp;

        amountOutRaw = _swap(direction, amountInRaw, minOutRaw);
        tradeCount++;

        uint256 equity = equityQuoteRaw(fairPrice);
        if (equity > peakEquityQuoteRaw) peakEquityQuoteRaw = equity;
        emit TradeExecuted(direction, amountInRaw, amountOutRaw, fairPrice, c.edgeBps, equity);

        _settleNote(noteId, direction, amountInRaw, amountOutRaw);

        if (equity < _drawdownFloor()) {
            halted = true;
            emit Halted(equity, _drawdownFloor());
            revert DrawdownBreached();
        }
    }

    function _checkNote(uint256 noteId, Direction direction, uint256 fairPrice) internal view {
        Prediction memory n = predictions[noteId];
        if (n.expiresAt == 0) revert UnknownNote();
        if (settled[noteId]) revert NoteAlreadySettled();
        if (block.timestamp > n.expiresAt) revert NoteExpired();
        if (n.direction != direction || n.fairPrice != fairPrice) revert NoteMismatch();
    }

    /// @dev Grade the claim against the fill, then move the size budget.
    function _settleNote(uint256 noteId, Direction direction, uint256 amountInRaw, uint256 amountOutRaw) internal {
        Prediction memory n = predictions[noteId];
        uint256 netQuote = direction == Direction.BUY ? riskToQuote(amountOutRaw, n.fairPrice) : amountOutRaw;
        int256 realised = int256((netQuote * 10000) / amountInRaw) - 10000;
        int256 predicted = int256(n.predictedBps);

        lastPredictedBps = predicted;
        lastRealizedBps = realised;

        bool missed = realised + int256(uint256(SWEAR_TOLERANCE_BPS)) < predicted;
        uint16 oldSize = sizeBps;

        if (missed) {
            missCount++;
            uint16 next = sizeBps / 2;
            if (next < MIN_SIZE_BPS) next = MIN_SIZE_BPS;
            sizeBps = next;
            emit Throttled(oldSize, next, predicted, realised);
        } else {
            hitCount++;
            if (sizeBps < MAX_SIZE_BPS) {
                uint32 grown = (uint32(sizeBps) * 5) / 4;
                sizeBps = grown > MAX_SIZE_BPS ? MAX_SIZE_BPS : uint16(grown);
                emit SizeRestored(oldSize, sizeBps);
            }
        }
        emit PredictionSettled(noteId, realised, missed, sizeBps);

        // Chain the outcome into the receipt head, so editing one entry breaks
        // every hash after it.
        bytes32 previous = receiptHead;
        bytes32 h = keccak256(abi.encode(previous, noteId, realised, missed, block.timestamp));
        receipt[noteId] = h;
        receiptHead = h;
        emit ReceiptChained(noteId, h, previous);
    }

    function _checkReference(Policy memory p, uint256 fairPrice, uint256 fairObservedAt) internal view {
        if (fairPrice == 0) revert InvalidConfig();
        if (fairObservedAt > block.timestamp || block.timestamp - fairObservedAt > p.fairMaxAgeSec) {
            revert StaleFairPrice();
        }
        if (lastFairPrice != 0) {
            uint256 diff = fairPrice > lastFairPrice ? fairPrice - lastFairPrice : lastFairPrice - fairPrice;
            if ((diff * 10000) / lastFairPrice > p.maxFairDeviationBps) revert FairPriceDeviation();
        }
    }

    function _checkTrade(Policy memory p, Direction direction, uint256 amountInRaw, uint256 minOutRaw, uint256 fairPrice)
        internal
        view
        returns (Check memory c)
    {
        if (minOutRaw == 0 || amountInRaw == 0) revert InvalidConfig();

        c.notional = direction == Direction.BUY ? amountInRaw : riskToQuote(amountInRaw, fairPrice);
        if (c.notional > effectiveMaxTradeQuoteRaw()) revert SizeExceeded();

        if (lastTradeAt != 0 && block.timestamp < lastTradeAt + p.cooldownSec) revert Cooldown();

        uint256 guaranteedQuote = direction == Direction.BUY ? riskToQuote(minOutRaw, fairPrice) : minOutRaw;
        uint256 requiredQuote = (c.notional * (10000 + p.minEdgeBps)) / 10000;
        if (guaranteedQuote < requiredQuote) revert EdgeTooSmall();
        c.edgeBps = ((guaranteedQuote - c.notional) * 10000) / c.notional;
    }

    function _swap(Direction direction, uint256 amountInRaw, uint256 minOutRaw) internal returns (uint256 amountOutRaw) {
        IERC20 tokenIn = direction == Direction.BUY ? quoteToken : riskToken;
        IERC20 tokenOut = direction == Direction.BUY ? riskToken : quoteToken;

        uint256 inBefore = tokenIn.balanceOf(address(this));
        uint256 outBefore = tokenOut.balanceOf(address(this));

        if (!tokenIn.approve(address(router), amountInRaw)) revert TransferFailed();
        router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: address(tokenIn),
                tokenOut: address(tokenOut),
                fee: poolFee,
                recipient: address(this),
                amountIn: amountInRaw,
                amountOutMinimum: minOutRaw,
                sqrtPriceLimitX96: 0
            })
        );
        tokenIn.approve(address(router), 0);

        if (tokenIn.balanceOf(address(this)) != inBefore - amountInRaw) revert TransferFailed();
        amountOutRaw = tokenOut.balanceOf(address(this)) - outBefore;
        if (amountOutRaw < minOutRaw) revert SlippageExceeded();
    }

    /* ---------------------------------------------------------- internals */

    function _pull(IERC20 token, uint256 amount) internal {
        if (amount == 0) revert InvalidConfig();
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        emit Deposited(address(token), amount);
    }

    function _send(IERC20 token, address to, uint256 amount) internal {
        if (!token.transfer(to, amount)) revert TransferFailed();
        emit Withdrawn(address(token), amount);
    }
}
