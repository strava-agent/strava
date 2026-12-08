// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AgentVault} from "./AgentVault.sol";
import {RentalMarketplace} from "./RentalMarketplace.sol";
import {PerformanceRegistry} from "./PerformanceRegistry.sol";

/// @title ExecutionManager
/// @notice The only path from the off-chain agent runtime to renter capital. The executor key
///         (held by the runtime) can request swaps; it cannot deposit, withdraw or change
///         permissions. Checks here: executor role, platform router allowlist, rental status
///         (expired rentals may only SELL back to the base token). AgentVault then enforces the
///         renter's own permissions and slippage bound. Every fill is recorded in PerformanceRegistry.
contract ExecutionManager is AccessControl, Pausable {
    bytes32 public constant EXECUTOR_ROLE = keccak256("EXECUTOR_ROLE");

    AgentVault public immutable vault;
    RentalMarketplace public immutable marketplace;
    PerformanceRegistry public immutable performance;

    /// Platform-level router allowlist: only routers verified against official deployments.
    mapping(address => bool) public verifiedRouter;

    event RouterVerified(address indexed router, bool verified);
    event TradeExecuted(uint256 indexed accountId, uint256 indexed agentId, uint256 indexed rentalId, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);

    error RouterNotVerified();
    error RentalExpired();
    error ZeroMinOut();

    constructor(AgentVault vault_, RentalMarketplace marketplace_, PerformanceRegistry performance_, address admin) {
        vault = vault_;
        marketplace = marketplace_;
        performance = performance_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    function executeSwap(
        uint256 accountId,
        address router,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata data
    ) external onlyRole(EXECUTOR_ROLE) whenNotPaused returns (uint256 amountOut) {
        if (!verifiedRouter[router]) revert RouterNotVerified();
        if (minAmountOut == 0) revert ZeroMinOut();
        AgentVault.Account memory a = vault.account(accountId);
        (, uint256 agentId,,) = marketplace.rentalInfo(a.rentalId);
        // After expiry the agent may only exit positions (sell back into the base token).
        if (!marketplace.isRentalActive(a.rentalId) && tokenOut != a.baseToken) revert RentalExpired();

        amountOut = vault.executeSwap(accountId, router, tokenIn, tokenOut, amountIn, minAmountOut, data);
        marketplace.markUsed(a.rentalId);
        performance.recordTrade(agentId, accountId, tokenIn, tokenOut, amountIn, amountOut);
        emit TradeExecuted(accountId, agentId, a.rentalId, tokenIn, tokenOut, amountIn, amountOut);
    }

    function setRouterVerified(address router, bool verified) external onlyRole(DEFAULT_ADMIN_ROLE) {
        verifiedRouter[router] = verified;
        emit RouterVerified(router, verified);
    }

    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }
}
