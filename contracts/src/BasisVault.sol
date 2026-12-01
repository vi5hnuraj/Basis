// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20V {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

/// @title BASIS vault
/// @notice Depositors supply USDT, the strategy trades the exchange-versus-pool
///         basis with it, and profits are split: 20% to the protocol on new high
///         water marks, 0.5% on exit, the rest stays with depositors.
/// @dev NAV is operator-reported, so it is bounded per update and rate-limited;
///      withdrawals settle per epoch with a shortfall index, so a reported loss
///      is shared pro rata instead of being won by whoever claims first.
///      Transfers of shares are disabled for the same reason.
contract BasisVault {
    uint256 public constant PERFORMANCE_FEE_BPS = 2000; // 20% of new profit
    uint256 public constant WITHDRAWAL_FEE_BPS = 50; // 0.5% on exit
    uint256 public constant NAV_PRECISION = 1e18;
    uint256 public constant MAX_UPDATE_DELTA_BPS = 2000; // hard ceiling: 20% per report
    uint256 public constant SHARE_SCALE = 1e12; // 18-decimal shares over 6-decimal assets
    uint64 public constant MIN_EPOCH_DURATION = 5 minutes;
    uint64 public constant MAX_EPOCH_DURATION = 30 days;

    IERC20V public immutable asset;
    uint8 public immutable assetDecimals;

    address public owner;
    address public operator;
    address public feeRecipient;
    address public strategy; // the BasisSession allowed to hold working capital

    bool public paused;
    bool public depositLocked;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    uint256 public idleAssets; // USDT held here
    uint256 public strategyAssets; // USDT deployed, reported by the operator
    uint256 public maxTotalAssets;
    uint256 public minDeposit;

    uint256 public highWaterMark = NAV_PRECISION; // assets per share, 1e18 scaled
    uint256 public lastReportAt;
    uint16 public maxUpdateDeltaBps = 200; // 2% per report by default
    uint32 public minUpdateInterval = 30 minutes;

    // epoch withdrawals
    uint64 public epochDuration = 1 hours;
    uint256 public currentEpoch;
    uint256 public epochStartedAt;
    uint256 public pendingLiabilities; // assets promised to queued withdrawers
    uint256 public shortfallIndexWad = NAV_PRECISION;
    mapping(uint256 => uint256) public epochSettledAt;
    mapping(uint256 => uint256) public epochIndexAtSettle;

    struct Request {
        uint256 shares;
        uint256 assets;
        uint256 epoch;
        bool claimed;
    }
    mapping(address => Request) public requests;

    event Deposited(address indexed user, uint256 assets, uint256 shares);
    event Withdrawn(address indexed user, uint256 assets, uint256 fee);
    event WithdrawalRequested(address indexed user, uint256 shares, uint256 assets, uint256 epoch);
    event EpochSettled(uint256 indexed epoch, uint256 totalAssetsAfter, uint256 indexWad);
    event Claimed(address indexed user, uint256 assets, uint256 fee);
    event NavReported(uint256 strategyAssets, uint256 navPerShare);
    event PerformanceFeeCharged(address indexed recipient, uint256 feeShares, uint256 newHwm);
    event Allocated(address indexed strategy, uint256 amount);
    event Recalled(address indexed strategy, uint256 amount);
    event RolesSet(address owner, address operator, address feeRecipient, address strategy);
    event CapsSet(uint256 maxTotalAssets, uint256 minDeposit);
    event Paused(bool paused);
    event DepositLocked(bool locked);
    event UpdateBoundsSet(uint16 maxDeltaBps, uint32 minInterval);
    event EpochDurationSet(uint64 duration);

    error NotOwner();
    error NotOperator();
    error InvalidConfig();
    error DepositsClosed();
    error BelowMinimum();
    error CapExceeded();
    error InsufficientShares();
    error InsufficientIdle();
    error UseRequestWithdrawal();
    error NothingRequested();
    error AlreadyClaimed();
    error EpochNotEnded();
    error EpochNotSettled();
    error UpdateTooFrequent();
    error UpdateDeltaTooLarge();
    error TransferDisabled();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        _;
    }

    constructor(address asset_, address owner_, address operator_, address feeRecipient_) {
        if (asset_ == address(0) || owner_ == address(0) || operator_ == address(0) || feeRecipient_ == address(0)) {
            revert InvalidConfig();
        }
        asset = IERC20V(asset_);
        assetDecimals = IERC20V(asset_).decimals();
        owner = owner_;
        operator = operator_;
        feeRecipient = feeRecipient_;
        minDeposit = 1 * 10 ** assetDecimals;
        maxTotalAssets = 100_000 * 10 ** assetDecimals;
        lastReportAt = block.timestamp;
        epochStartedAt = block.timestamp;
    }

    /* --------------------------------------------------------------- views */

    /// @notice Assets the vault controls: idle balances plus deployed capital.
    function totalAssets() public view returns (uint256) {
        return idleAssets + strategyAssets;
    }

    /// @notice Assets per 1e18 shares, 1e18 scaled. One share starts at 1 USDT.
    function navPerShare() public view returns (uint256) {
        if (totalSupply == 0) return highWaterMark;
        return (totalAssets() * SHARE_SCALE * NAV_PRECISION) / totalSupply;
    }

    function sharesForAssets(uint256 assets) public view returns (uint256) {
        return (assets * SHARE_SCALE * NAV_PRECISION) / navPerShare();
    }

    function assetsForShares(uint256 shares) public view returns (uint256) {
        return (shares * navPerShare()) / NAV_PRECISION / SHARE_SCALE;
    }

    function epochEndsAt() public view returns (uint256) {
        return epochStartedAt + epochDuration;
    }

    function sharePriceInAssets() external view returns (uint256) {
        return navPerShare();
    }

    /* ---------------------------------------------------------- deposits */

    function deposit(uint256 assets) external returns (uint256 shares) {
        if (paused || depositLocked) revert DepositsClosed();
        if (assets < minDeposit) revert BelowMinimum();
        if (totalAssets() + assets > maxTotalAssets) revert CapExceeded();

        shares = sharesForAssets(assets);
        if (shares == 0) revert BelowMinimum();

        if (!asset.transferFrom(msg.sender, address(this), assets)) revert TransferFailed();
        idleAssets += assets;
        totalSupply += shares;
        balanceOf[msg.sender] += shares;
        emit Deposited(msg.sender, assets, shares);
    }

    /// @notice Instant exit, only while idle capital covers it and no queue is open.
    function withdraw(uint256 shares) external returns (uint256 assets) {
        if (paused) revert DepositsClosed();
        uint256 held = balanceOf[msg.sender];
        if (shares == 0 || shares > held) revert InsufficientShares();
        if (pendingLiabilities != 0) revert UseRequestWithdrawal();

        assets = assetsForShares(shares);
        if (assets > idleAssets) revert UseRequestWithdrawal();

        uint256 fee = (assets * WITHDRAWAL_FEE_BPS) / 10000;
        balanceOf[msg.sender] = held - shares;
        totalSupply -= shares;
        idleAssets -= assets;

        if (!asset.transfer(feeRecipient, fee)) revert TransferFailed();
        if (!asset.transfer(msg.sender, assets - fee)) revert TransferFailed();
        assets = assets - fee;
        emit Withdrawn(msg.sender, assets, fee);
    }

    /* ------------------------------------------------- epoch withdrawals */

    /// @notice Queues an exit at today's NAV. The payout is finalised when the
    ///         epoch settles, so a loss reported in between is shared pro rata.
    function requestWithdrawal(uint256 shares) external {
        if (paused) revert DepositsClosed();
        uint256 held = balanceOf[msg.sender];
        if (shares == 0 || shares > held) revert InsufficientShares();
        if (requests[msg.sender].shares != 0) revert NothingRequested();

        uint256 assets = assetsForShares(shares);
        balanceOf[msg.sender] = held - shares;
        totalSupply -= shares;
        pendingLiabilities += assets;

        requests[msg.sender] = Request({shares: shares, assets: assets, epoch: currentEpoch, claimed: false});
        emit WithdrawalRequested(msg.sender, shares, assets, currentEpoch);
    }

    /// @notice Closes the epoch. If reported assets cannot cover what was
    ///         promised, the shortfall index haircuts every claim equally.
    function settleEpoch() external onlyOperator {
        if (block.timestamp < epochEndsAt()) revert EpochNotEnded();

        uint256 index = NAV_PRECISION;
        uint256 owed = pendingLiabilities;
        uint256 available = totalAssets();
        if (owed > available) index = (available * NAV_PRECISION) / owed;
        if (index < shortfallIndexWad) shortfallIndexWad = index;

        epochSettledAt[currentEpoch] = block.timestamp;
        epochIndexAtSettle[currentEpoch] = shortfallIndexWad;
        emit EpochSettled(currentEpoch, available, shortfallIndexWad);
        currentEpoch += 1;
        epochStartedAt = block.timestamp;
    }

    function claim() external returns (uint256 paid) {
        Request memory r = requests[msg.sender];
        if (r.shares == 0) revert NothingRequested();
        if (r.claimed) revert AlreadyClaimed();
        if (epochSettledAt[r.epoch] == 0) revert EpochNotSettled();

        uint256 index = epochIndexAtSettle[r.epoch];
        uint256 gross = (r.assets * index) / NAV_PRECISION;
        uint256 fee = (gross * WITHDRAWAL_FEE_BPS) / 10000;
        paid = gross - fee;
        if (paid > idleAssets) revert InsufficientIdle();

        requests[msg.sender].claimed = true;
        pendingLiabilities -= r.assets;
        idleAssets -= gross;

        if (!asset.transfer(feeRecipient, fee)) revert TransferFailed();
        if (!asset.transfer(msg.sender, paid)) revert TransferFailed();
        emit Claimed(msg.sender, paid, fee);
    }

    /* ---------------------------------------------------------- strategy */

    /// @notice Moves idle capital to the trading session.
    function allocate(uint256 amount) external onlyOperator {
        if (strategy == address(0)) revert InvalidConfig();
        if (amount > idleAssets) revert InsufficientIdle();
        idleAssets -= amount;
        strategyAssets += amount;
        if (!asset.transfer(strategy, amount)) revert TransferFailed();
        emit Allocated(strategy, amount);
    }

    /// @notice Books capital the strategy already sent back. The strategy
    ///         transfers first; this call only reconciles the books, so the
    ///         vault never depends on an allowance it cannot see.
    function recall(uint256 amount) external onlyOperator {
        if (amount > strategyAssets) revert InsufficientIdle();
        if (asset.balanceOf(address(this)) < idleAssets + amount) revert InsufficientIdle();
        strategyAssets -= amount;
        idleAssets += amount;
        emit Recalled(strategy, amount);
    }

    /// @notice Operator reports what the deployed capital is now worth.
    ///         Bounded two ways: each update may move NAV by at most
    ///         maxUpdateDeltaBps, and updates are rate limited.
    function reportNav(uint256 newStrategyAssets) external onlyOperator {
        if (newStrategyAssets == strategyAssets) revert InvalidConfig();
        if (block.timestamp < lastReportAt + minUpdateInterval) revert UpdateTooFrequent();

        uint256 before = navPerShare();
        uint256 totalBefore = totalAssets();
        uint256 candidateTotal = idleAssets + newStrategyAssets;
        uint256 delta = candidateTotal > totalBefore ? candidateTotal - totalBefore : totalBefore - candidateTotal;
        if (totalBefore != 0 && (delta * 10000) / totalBefore > maxUpdateDeltaBps) revert UpdateDeltaTooLarge();

        strategyAssets = newStrategyAssets;
        lastReportAt = block.timestamp;

        uint256 afterNav = navPerShare();
        emit NavReported(newStrategyAssets, afterNav);

        if (afterNav > highWaterMark && totalSupply != 0) {
            uint256 gainPerShare = afterNav - highWaterMark;
            uint256 gainAssets = (gainPerShare * totalSupply) / NAV_PRECISION / SHARE_SCALE;
            uint256 feeAssets = (gainAssets * PERFORMANCE_FEE_BPS) / 10000;
            // Shares whose value, after their own dilution, equals feeAssets.
            uint256 feeShares = feeAssets == 0 ? 0 : (feeAssets * totalSupply) / (totalAssets() - feeAssets);
            if (feeShares != 0) {
                totalSupply += feeShares;
                balanceOf[feeRecipient] += feeShares;
                highWaterMark = navPerShare();
                emit PerformanceFeeCharged(feeRecipient, feeShares, highWaterMark);
            } else {
                highWaterMark = afterNav;
            }
        } else if (afterNav > highWaterMark) {
            highWaterMark = afterNav;
        }
    }

    /* -------------------------------------------------------------- admin */

    function setRoles(address owner_, address operator_, address feeRecipient_, address strategy_) external onlyOwner {
        if (owner_ == address(0) || operator_ == address(0) || feeRecipient_ == address(0)) revert InvalidConfig();
        owner = owner_;
        operator = operator_;
        feeRecipient = feeRecipient_;
        strategy = strategy_;
        emit RolesSet(owner_, operator_, feeRecipient_, strategy_);
    }

    function setCaps(uint256 maxTotal_, uint256 minDeposit_) external onlyOwner {
        if (maxTotal_ < minDeposit_) revert InvalidConfig();
        maxTotalAssets = maxTotal_;
        minDeposit = minDeposit_;
        emit CapsSet(maxTotal_, minDeposit_);
    }

    function setUpdateBounds(uint16 maxDeltaBps, uint32 minInterval) external onlyOwner {
        if (maxDeltaBps == 0 || maxDeltaBps > MAX_UPDATE_DELTA_BPS || minInterval == 0) revert InvalidConfig();
        maxUpdateDeltaBps = maxDeltaBps;
        minUpdateInterval = minInterval;
        emit UpdateBoundsSet(maxDeltaBps, minInterval);
    }

    function setEpochDuration(uint64 duration) external onlyOwner {
        if (duration < MIN_EPOCH_DURATION || duration > MAX_EPOCH_DURATION) revert InvalidConfig();
        epochDuration = duration;
        emit EpochDurationSet(duration);
    }

    function setPaused(bool p) external onlyOperator {
        paused = p;
        emit Paused(p);
    }

    function setDepositLocked(bool locked) external onlyOwner {
        depositLocked = locked;
        emit DepositLocked(locked);
    }

    /// @notice Shares are not transferable: NAV is operator-reported, so a
    ///         secondary market would price an unaudited claim.
    function transfer(address, uint256) external pure returns (bool) {
        revert TransferDisabled();
    }
}
