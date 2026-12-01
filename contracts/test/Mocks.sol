// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory n, string memory s, uint8 d) {
        name = n;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "ALLOWANCE");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "BALANCE");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @notice Minimal V3 pool stub: identity plus fee, enough for constructor checks.
contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    uint256 public liquidity = 1e18;
    uint160 public sqrtPriceX96;

    constructor(address a, address b, uint24 f) {
        token0 = a;
        token1 = b;
        fee = f;
    }

    // price is set through setPrice(); slot0 starts empty until then

    function setLiquidity(uint256 l) external {
        liquidity = l;
    }

    function setSqrtPrice(uint160 s) external {
        sqrtPriceX96 = s;
    }

    /// @notice Sets the price for a risk(18)/quote(6) pool by deriving sqrtPriceX96.
    ///         sqrtP = 2^96 * sqrt(price) / 1e15 for an 18/6 pair.
    function setPrice(uint256 price1e18) external {
        sqrtPriceX96 = uint160((_sqrt(price1e18) * (2 ** 96)) / 1e15);
    }

    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = (x + 1) / 2;
        while (y < z) {
            z = y;
            y = (x / y + y) / 2;
        }
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPriceX96, 0, 0, 0, 0, 0, true);
    }
}

contract MockV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public pools;

    function setPool(address tokenA, address tokenB, uint24 fee, address pool) external {
        pools[tokenA][tokenB][fee] = pool;
        pools[tokenB][tokenA][fee] = pool;
    }

    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address) {
        return pools[tokenA][tokenB][fee];
    }
}

/// @notice SwapRouter02 stand-in: constant product, 30 bps, reserves held here.
contract MockV3Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    address public immutable factory;
    address public immutable WETH9;

    constructor(address factory_, address weth_) {
        factory = factory_;
        WETH9 = weth_;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        uint256 reserveIn = MockERC20(p.tokenIn).balanceOf(address(this));
        uint256 reserveOut = MockERC20(p.tokenOut).balanceOf(address(this));

        MockERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);

        uint256 amountInWithFee = p.amountIn * 997;
        amountOut = (reserveOut * amountInWithFee) / (reserveIn * 1000 + amountInWithFee);
        require(amountOut >= p.amountOutMinimum, "SLIPPAGE");
        require(amountOut < reserveOut, "LIQUIDITY");

        MockERC20(p.tokenOut).transfer(p.recipient, amountOut);
    }

    function quoteOut(address tokenIn, address tokenOut, uint256 amountIn) external view returns (uint256) {
        uint256 reserveIn = MockERC20(tokenIn).balanceOf(address(this));
        uint256 reserveOut = MockERC20(tokenOut).balanceOf(address(this));
        uint256 amountInWithFee = amountIn * 997;
        return (reserveOut * amountInWithFee) / (reserveIn * 1000 + amountInWithFee);
    }
}
