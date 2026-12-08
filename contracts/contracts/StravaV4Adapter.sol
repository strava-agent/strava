// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

// ───────────── Minimal Uniswap v4 interfaces (hand-written; v4-core needs solc 0.8.26) ─────────────

/// @dev Field order and types must match v4-core's PoolKey exactly (Currency/IHooks are addresses).
struct PoolKey {
    address currency0; // address(0) = native ETH
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified; // negative = exact input
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    /// @return swapDelta BalanceDelta: amount0 in the upper 128 bits, amount1 in the lower 128 bits
    ///         (both int128, from the caller's perspective: negative = owed to the pool).
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

interface IWETH9 {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @title StravaV4Adapter
/// @notice Lets AgentVault trade Uniswap v4 pools (including hooked, native-ETH pools) through the
///         same "approve exact amount → call router → measure balance deltas" pattern it uses for
///         Uniswap V3. The vault treats this contract as a router.
///
/// Trust model:
///  - Stateless and permissionless: anyone may call it, but output (and any unspent input) is only
///    ever sent to `msg.sender`. There is no recipient parameter, so funds cannot be redirected.
///  - It holds no balances between calls. Native ETH is only accepted from WETH (unwrap) and the
///    PoolManager (take).
///  - The PoolKey (and so the hook) is chosen by the caller. A malicious hook can at most give the
///    caller a bad price; the caller's `minAmountOut` (and AgentVault's own delta check) bound that.
///    Which pools may be traded is the off-chain executor's / vault's responsibility, not this
///    contract's.
///  - Trusts the configured PoolManager and WETH (immutable, verified official deployments).
contract StravaV4Adapter is IUnlockCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    IPoolManager public immutable poolManager;
    address public immutable weth;

    /// @dev Set only for the duration of our own `poolManager.unlock` call.
    bool private _swapping;

    event V4Swap(
        address indexed caller,
        bytes32 indexed poolId,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut
    );

    error InvalidAmount();
    error InvalidPair();
    error NotPoolManager();
    error UnexpectedDelta();
    error InsufficientOutput();
    error UnexpectedEth();

    constructor(IPoolManager poolManager_, address weth_) {
        poolManager = poolManager_;
        weth = weth_;
    }

    /// @notice Exact-input single-pool swap. Pulls `amountIn` of the input ERC-20 (WETH when the input
    ///         currency is native ETH) from the caller and sends the full output (WETH when the output
    ///         is native ETH) plus any unspent input back to the caller.
    function swapExactInputSingle(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint128 minAmountOut)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        if (amountIn == 0 || amountIn > uint128(type(int128).max)) revert InvalidAmount();
        (address currencyIn, address currencyOut) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        IERC20 tokenIn = IERC20(currencyIn == address(0) ? weth : currencyIn);
        IERC20 tokenOut = IERC20(currencyOut == address(0) ? weth : currencyOut);
        if (address(tokenIn) == address(tokenOut)) revert InvalidPair();

        uint256 outBefore = tokenOut.balanceOf(address(this));
        uint256 received = _pullInput(tokenIn, amountIn, currencyIn == address(0));

        _swapping = true;
        (uint256 paid,) = abi.decode(poolManager.unlock(abi.encode(key, zeroForOne, received)), (uint256, uint256));
        _swapping = false;

        // Any native ETH held now is native output or unspent native input: wrap it all (we hold
        // nothing between calls), so both sides are plain ERC-20 again.
        if (address(this).balance > 0) IWETH9(weth).deposit{value: address(this).balance}();
        if (received > paid) tokenIn.safeTransfer(msg.sender, received - paid);

        amountOut = tokenOut.balanceOf(address(this)) - outBefore;
        if (amountOut < minAmountOut || amountOut == 0) revert InsufficientOutput();
        tokenOut.safeTransfer(msg.sender, amountOut);

        emit V4Swap(msg.sender, keccak256(abi.encode(key)), address(tokenIn), address(tokenOut), paid, amountOut);
    }

    /// @dev Pulls `amount` from the caller (measured by balance delta, in case of fee-on-transfer
    ///      tokens) and unwraps it when the pool's input currency is native ETH.
    function _pullInput(IERC20 token, uint256 amount, bool unwrap) private returns (uint256 received) {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        received = token.balanceOf(address(this)) - before;
        if (received == 0) revert InvalidAmount();
        if (unwrap) IWETH9(weth).withdraw(received);
    }

    /// @dev Called by the PoolManager inside `unlock`. Swaps, pays what we owe, takes what we're owed.
    ///      The PoolManager itself reverts the whole unlock if any delta is left unsettled.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager) || !_swapping) revert NotPoolManager();
        (PoolKey memory key, bool zeroForOne, uint256 amountIn) = abi.decode(data, (PoolKey, bool, uint256));

        int256 delta = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE
            }),
            ""
        );
        // The returned delta already includes any hook deltas (afterSwapReturnDelta / beforeSwapReturnDelta).
        int128 amount0 = int128(delta >> 128); // arithmetic shift keeps the sign of the upper half
        int128 amount1 = int128(delta); // truncation keeps the lower 128 bits as a signed value
        (int128 deltaIn, int128 deltaOut) = zeroForOne ? (amount0, amount1) : (amount1, amount0);
        if (deltaIn > 0 || deltaOut < 0) revert UnexpectedDelta();

        uint256 paid = uint256(uint128(-deltaIn));
        uint256 taken = uint256(uint128(deltaOut));
        if (paid > amountIn) revert UnexpectedDelta();

        (address currencyIn, address currencyOut) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        if (paid > 0) {
            if (currencyIn == address(0)) {
                poolManager.settle{value: paid}();
            } else {
                poolManager.sync(currencyIn);
                IERC20(currencyIn).safeTransfer(address(poolManager), paid);
                poolManager.settle();
            }
        }
        if (taken > 0) poolManager.take(currencyOut, address(this), taken);
        return abi.encode(paid, taken);
    }

    /// @dev Native ETH arrives only from WETH.withdraw and PoolManager.take.
    receive() external payable {
        if (msg.sender != weth && msg.sender != address(poolManager)) revert UnexpectedEth();
    }
}
