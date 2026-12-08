// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {RentalMarketplace} from "./RentalMarketplace.sol";

interface IWETH {
    function deposit() external payable;
}

/// @title AgentVault
/// @notice Non-custodial capital accounts for rented agents. One account per rental, owned by the
///         renter. Only the renter can deposit, withdraw or change permissions. The only thing the
///         execution layer can do is swap inside the account, through a router the renter
///         approved, within the renter's limits, with the output landing back in the account.
///         Withdrawals work while paused and after the rental has expired.
contract AgentVault is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Permissions {
        bool tradingEnabled;
        bool allowBuy;
        bool allowSell;
        uint256 maxTradeSize; // max base-token amount per buy
        uint256 maxDailyBuyVolume; // max base-token amount bought per UTC day (0 = unlimited)
    }

    struct Account {
        address owner;
        uint256 rentalId;
        address baseToken; // quote asset the agent trades against (e.g. WETH or USDG)
        bool emergencyStopped;
        Permissions permissions;
    }

    RentalMarketplace public immutable marketplace;
    address public executionManager;
    address public weth;

    uint256 public nextAccountId = 1;
    mapping(uint256 => Account) private _accounts;
    mapping(uint256 => uint256) public accountOfRental;
    mapping(uint256 => mapping(address => uint256)) public balanceOf; // accountId => token => amount
    mapping(uint256 => mapping(address => bool)) public tokenAllowed; // renter-approved tokens
    mapping(uint256 => mapping(address => bool)) public routerAllowed; // renter-approved routers
    mapping(uint256 => mapping(uint256 => uint256)) public dailyBuyVolume; // accountId => day => amount

    event AccountOpened(uint256 indexed accountId, uint256 indexed rentalId, address indexed owner, address baseToken);
    event Deposited(uint256 indexed accountId, address indexed token, uint256 amount);
    event Withdrawn(uint256 indexed accountId, address indexed token, uint256 amount);
    event PermissionsUpdated(uint256 indexed accountId, Permissions permissions);
    event TokenPermission(uint256 indexed accountId, address token, bool allowed);
    event RouterPermission(uint256 indexed accountId, address router, bool allowed);
    event EmergencyStop(uint256 indexed accountId, bool active);
    event SwapExecuted(uint256 indexed accountId, address router, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);

    error NotOwner();
    error NotExecutionManager();
    error UnknownAccount();
    error AccountExists();
    error InsufficientBalance();
    error TradingDisabled();
    error SideNotAllowed();
    error TokenNotApproved();
    error RouterNotApproved();
    error TradeTooLarge();
    error DailyLimit();
    error SlippageExceeded();
    error SwapFailed();
    error InvalidPair();
    error ZeroAmount();
    error WethNotConfigured();

    constructor(RentalMarketplace marketplace_, address admin) {
        marketplace = marketplace_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    modifier onlyOwnerOf(uint256 accountId) {
        address owner = _accounts[accountId].owner;
        if (owner == address(0)) revert UnknownAccount();
        if (owner != msg.sender) revert NotOwner();
        _;
    }

    // ───────────── Renter actions ─────────────

    function openAccount(uint256 rentalId, address baseToken) external returns (uint256 accountId) {
        (address renter,,,) = marketplace.rentalInfo(rentalId);
        if (renter != msg.sender) revert NotOwner();
        if (accountOfRental[rentalId] != 0) revert AccountExists();
        if (baseToken == address(0)) revert InvalidPair();
        accountId = nextAccountId++;
        // Trading starts DISABLED. The renter must explicitly configure and enable it.
        _accounts[accountId] = Account({
            owner: msg.sender,
            rentalId: rentalId,
            baseToken: baseToken,
            emergencyStopped: false,
            permissions: Permissions({tradingEnabled: false, allowBuy: true, allowSell: true, maxTradeSize: 0, maxDailyBuyVolume: 0})
        });
        accountOfRental[rentalId] = accountId;
        tokenAllowed[accountId][baseToken] = true;
        emit AccountOpened(accountId, rentalId, msg.sender, baseToken);
    }

    function deposit(uint256 accountId, address token, uint256 amount) external nonReentrant whenNotPaused onlyOwnerOf(accountId) {
        if (amount == 0) revert ZeroAmount();
        if (!tokenAllowed[accountId][token]) revert TokenNotApproved();
        IERC20 erc20 = IERC20(token);
        uint256 before = erc20.balanceOf(address(this));
        erc20.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = erc20.balanceOf(address(this)) - before;
        balanceOf[accountId][token] += received;
        emit Deposited(accountId, token, received);
    }

    /// @notice Wraps ETH into WETH for accounts whose base token is WETH.
    function depositETH(uint256 accountId) external payable nonReentrant whenNotPaused onlyOwnerOf(accountId) {
        if (weth == address(0)) revert WethNotConfigured();
        if (msg.value == 0) revert ZeroAmount();
        if (!tokenAllowed[accountId][weth]) revert TokenNotApproved();
        IWETH(weth).deposit{value: msg.value}();
        balanceOf[accountId][weth] += msg.value;
        emit Deposited(accountId, weth, msg.value);
    }

    /// @notice Always available to the owner: while paused, after expiry and after an emergency stop.
    function withdraw(uint256 accountId, address token, uint256 amount) external nonReentrant onlyOwnerOf(accountId) {
        if (amount == 0) revert ZeroAmount();
        if (balanceOf[accountId][token] < amount) revert InsufficientBalance();
        balanceOf[accountId][token] -= amount;
        IERC20(token).safeTransfer(msg.sender, amount);
        emit Withdrawn(accountId, token, amount);
    }

    function setPermissions(uint256 accountId, Permissions calldata permissions) external onlyOwnerOf(accountId) {
        if (permissions.tradingEnabled && _accounts[accountId].emergencyStopped) revert TradingDisabled();
        _accounts[accountId].permissions = permissions;
        emit PermissionsUpdated(accountId, permissions);
    }

    function setTokenAllowed(uint256 accountId, address token, bool allowed) external onlyOwnerOf(accountId) {
        if (token == _accounts[accountId].baseToken && !allowed) revert InvalidPair();
        tokenAllowed[accountId][token] = allowed;
        emit TokenPermission(accountId, token, allowed);
    }

    function setRouterAllowed(uint256 accountId, address router, bool allowed) external onlyOwnerOf(accountId) {
        routerAllowed[accountId][router] = allowed;
        emit RouterPermission(accountId, router, allowed);
    }

    /// @notice Immediately revokes all trading for the account. Cleared only by the owner.
    function emergencyStop(uint256 accountId) external onlyOwnerOf(accountId) {
        _accounts[accountId].emergencyStopped = true;
        _accounts[accountId].permissions.tradingEnabled = false;
        emit EmergencyStop(accountId, true);
    }

    function clearEmergencyStop(uint256 accountId) external onlyOwnerOf(accountId) {
        _accounts[accountId].emergencyStopped = false;
        emit EmergencyStop(accountId, false);
    }

    // ───────────── Execution (ExecutionManager only) ─────────────

    /// @notice Swaps inside an account. Approves exactly `amountIn` to the router, calls it, resets
    ///         the approval, and verifies by balance deltas that at most `amountIn` left the vault
    ///         and at least `minAmountOut` arrived.
    function executeSwap(
        uint256 accountId,
        address router,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata data
    ) external nonReentrant whenNotPaused returns (uint256 amountOut) {
        if (msg.sender != executionManager) revert NotExecutionManager();
        Account storage a = _accounts[accountId];
        if (a.owner == address(0)) revert UnknownAccount();
        _checkPermissions(accountId, a, router, tokenIn, tokenOut, amountIn);
        if (balanceOf[accountId][tokenIn] < amountIn) revert InsufficientBalance();

        uint256 spent;
        (spent, amountOut) = _swap(router, tokenIn, tokenOut, amountIn, data);
        if (amountOut < minAmountOut || amountOut == 0) revert SlippageExceeded();

        balanceOf[accountId][tokenIn] -= spent;
        balanceOf[accountId][tokenOut] += amountOut;
        emit SwapExecuted(accountId, router, tokenIn, tokenOut, spent, amountOut);
    }

    /// @dev Exact approval → router call → approval reset, measured by vault-wide balance deltas.
    function _swap(address router, address tokenIn, address tokenOut, uint256 amountIn, bytes calldata data)
        private
        returns (uint256 spent, uint256 received)
    {
        IERC20 inToken = IERC20(tokenIn);
        IERC20 outToken = IERC20(tokenOut);
        uint256 inBefore = inToken.balanceOf(address(this));
        uint256 outBefore = outToken.balanceOf(address(this));

        inToken.forceApprove(router, amountIn);
        (bool ok,) = router.call(data);
        inToken.forceApprove(router, 0);
        if (!ok) revert SwapFailed();

        spent = inBefore - inToken.balanceOf(address(this));
        received = outToken.balanceOf(address(this)) - outBefore;
        if (spent > amountIn) revert SwapFailed();
    }

    function _checkPermissions(uint256 accountId, Account storage a, address router, address tokenIn, address tokenOut, uint256 amountIn) private {
        if (amountIn == 0) revert ZeroAmount();
        if (a.emergencyStopped || !a.permissions.tradingEnabled) revert TradingDisabled();
        if (!routerAllowed[accountId][router]) revert RouterNotApproved();
        if (tokenIn == tokenOut) revert InvalidPair();
        bool isBuy = tokenIn == a.baseToken;
        bool isSell = tokenOut == a.baseToken;
        if (!isBuy && !isSell) revert InvalidPair();
        if (!tokenAllowed[accountId][tokenIn] || !tokenAllowed[accountId][tokenOut]) revert TokenNotApproved();
        if (isBuy) {
            if (!a.permissions.allowBuy) revert SideNotAllowed();
            if (amountIn > a.permissions.maxTradeSize) revert TradeTooLarge();
            uint256 day = block.timestamp / 1 days;
            uint256 volume = dailyBuyVolume[accountId][day] + amountIn;
            if (a.permissions.maxDailyBuyVolume != 0 && volume > a.permissions.maxDailyBuyVolume) revert DailyLimit();
            dailyBuyVolume[accountId][day] = volume;
        } else if (!a.permissions.allowSell) {
            revert SideNotAllowed();
        }
    }

    // ───────────── Views & admin ─────────────

    function account(uint256 accountId) external view returns (Account memory) {
        return _accounts[accountId];
    }

    function setExecutionManager(address manager) external onlyRole(DEFAULT_ADMIN_ROLE) {
        executionManager = manager;
    }

    /// @notice Set only after verifying the canonical WETH address for the network.
    function setWeth(address weth_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        weth = weth_;
    }

    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }
}
