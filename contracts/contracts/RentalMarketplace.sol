// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AgentRegistry} from "./AgentRegistry.sol";

/// @title RentalMarketplace
/// @notice Sells time-boxed agent rentals for ETH or allow-listed ERC-20s (e.g. USDG) and splits
///         every payment between creator and treasury. Payments sit in escrow for REFUND_WINDOW so
///         a renter can cancel an unused rental for a full refund; afterwards anyone can settle
///         them into withdrawable balances (pull payments, no unbounded loops).
///         Rental payments are completely separate from trading capital (see AgentVault).
contract RentalMarketplace is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant EXECUTION_ROLE = keccak256("EXECUTION_ROLE");
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_PLATFORM_FEE_BPS = 3_000;
    uint64 public constant REFUND_WINDOW = 1 hours;
    address public constant ETH = address(0);

    struct Rental {
        uint256 agentId;
        address renter;
        uint64 startsAt;
        uint64 expiresAt;
        uint32 version;
        uint256 initialPaymentId;
        bool used;
    }

    struct Payment {
        uint256 rentalId;
        address token;
        address payout;
        uint256 creatorAmount;
        uint256 platformAmount;
        uint64 releaseAt;
        bool settled;
    }

    AgentRegistry public immutable registry;
    address public treasury;
    uint256 public platformFeeBps;

    mapping(address => bool) public allowedTokens;
    /// agentId => plan days => token => price (0 = plan not offered)
    mapping(uint256 => mapping(uint32 => mapping(address => uint256))) public prices;

    uint256 public nextRentalId = 1;
    uint256 public nextPaymentId = 1;
    mapping(uint256 => Rental) public rentals;
    mapping(uint256 => Payment) public payments;
    mapping(address => mapping(uint256 => uint256)) public activeRentalOf; // renter => agentId => rentalId

    /// Withdrawable balances: account => token => amount (creators and treasury)
    mapping(address => mapping(address => uint256)) public balances;

    event AgentRented(
        uint256 indexed rentalId,
        uint256 indexed agentId,
        address indexed renter,
        address token,
        uint256 amount,
        uint256 creatorAmount,
        uint256 platformAmount,
        uint64 expiresAt,
        uint32 version
    );
    event RentalRenewed(uint256 indexed rentalId, uint256 paymentId, uint64 expiresAt, uint256 amount);
    event RentalCancelled(uint256 indexed rentalId, uint256 refunded);
    event PaymentSettled(uint256 indexed paymentId, address payout, uint256 creatorAmount, uint256 platformAmount);
    event Withdrawn(address indexed account, address indexed token, uint256 amount);
    event PriceSet(uint256 indexed agentId, uint32 planDays, address token, uint256 price);
    event PlatformFeeChanged(uint256 previous, uint256 next);
    event TreasuryChanged(address treasury);
    event TokenAllowed(address token, bool allowed);

    error NotRentable();
    error PlanUnavailable();
    error TokenNotAllowed();
    error WrongPayment();
    error AlreadyRenting();
    error CreatorCannotRent();
    error NotRenter();
    error NotCreator();
    error RefundWindowClosed();
    error RentalUsed();
    error NotReleased();
    error NothingToWithdraw();
    error FeeTooHigh();
    error ZeroAddress();
    error TransferFailed();
    error UnknownRental();

    constructor(AgentRegistry registry_, address admin, address treasury_, uint256 platformFeeBps_) {
        if (admin == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (platformFeeBps_ > MAX_PLATFORM_FEE_BPS) revert FeeTooHigh();
        registry = registry_;
        treasury = treasury_;
        platformFeeBps = platformFeeBps_;
        allowedTokens[ETH] = true;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ───────────── Creator pricing ─────────────

    function setPrice(uint256 agentId, uint32 planDays, address token, uint256 price) external {
        if (registry.creatorOf(agentId) != msg.sender) revert NotCreator();
        if (!allowedTokens[token]) revert TokenNotAllowed();
        if (planDays == 0 || planDays > 365) revert PlanUnavailable();
        prices[agentId][planDays][token] = price;
        emit PriceSet(agentId, planDays, token, price);
    }

    // ───────────── Renting ─────────────

    function rent(uint256 agentId, uint32 planDays, address token) external payable nonReentrant whenNotPaused returns (uint256 rentalId) {
        if (!registry.isRentable(agentId)) revert NotRentable();
        if (registry.creatorOf(agentId) == msg.sender) revert CreatorCannotRent();
        uint256 existing = activeRentalOf[msg.sender][agentId];
        if (existing != 0 && rentals[existing].expiresAt > block.timestamp) revert AlreadyRenting();

        rentalId = nextRentalId++;
        uint64 expiresAt = uint64(block.timestamp) + uint64(planDays) * 1 days;
        uint32 pinned = registry.latestVersion(agentId);
        (uint256 paymentId, uint256 amount, uint256 creatorAmount, uint256 platformAmount) = _collect(rentalId, agentId, planDays, token);

        rentals[rentalId] = Rental({
            agentId: agentId,
            renter: msg.sender,
            startsAt: uint64(block.timestamp),
            expiresAt: expiresAt,
            version: pinned,
            initialPaymentId: paymentId,
            used: false
        });
        activeRentalOf[msg.sender][agentId] = rentalId;
        emit AgentRented(rentalId, agentId, msg.sender, token, amount, creatorAmount, platformAmount, expiresAt, pinned);
    }

    function renew(uint256 rentalId, uint32 planDays, address token) external payable nonReentrant whenNotPaused {
        Rental storage r = rentals[rentalId];
        if (r.renter != msg.sender) revert NotRenter();
        if (!registry.isRentable(r.agentId)) revert NotRentable();
        (uint256 paymentId, uint256 amount,,) = _collect(rentalId, r.agentId, planDays, token);
        uint64 base = r.expiresAt > block.timestamp ? r.expiresAt : uint64(block.timestamp);
        r.expiresAt = base + uint64(planDays) * 1 days;
        activeRentalOf[msg.sender][r.agentId] = rentalId;
        emit RentalRenewed(rentalId, paymentId, r.expiresAt, amount);
    }

    /// @notice Full refund if cancelled within REFUND_WINDOW and the agent never traded for this rental.
    function cancel(uint256 rentalId) external nonReentrant {
        Rental storage r = rentals[rentalId];
        if (r.renter != msg.sender) revert NotRenter();
        if (block.timestamp >= r.startsAt + REFUND_WINDOW) revert RefundWindowClosed();
        if (r.used) revert RentalUsed();
        Payment storage p = payments[r.initialPaymentId];
        if (p.settled) revert RefundWindowClosed();
        uint256 refund = p.creatorAmount + p.platformAmount;
        p.settled = true;
        p.creatorAmount = 0;
        p.platformAmount = 0;
        r.expiresAt = uint64(block.timestamp);
        _send(p.token, msg.sender, refund);
        emit RentalCancelled(rentalId, refund);
    }

    /// @notice Called by ExecutionManager on the first trade of a rental; ends refund eligibility.
    function markUsed(uint256 rentalId) external onlyRole(EXECUTION_ROLE) {
        rentals[rentalId].used = true;
    }

    // ───────────── Settlement & withdrawals ─────────────

    function settle(uint256[] calldata paymentIds) external {
        for (uint256 i = 0; i < paymentIds.length; i++) {
            Payment storage p = payments[paymentIds[i]];
            if (p.settled || p.payout == address(0)) continue;
            if (block.timestamp < p.releaseAt) revert NotReleased();
            p.settled = true;
            balances[p.payout][p.token] += p.creatorAmount;
            balances[treasury][p.token] += p.platformAmount;
            emit PaymentSettled(paymentIds[i], p.payout, p.creatorAmount, p.platformAmount);
        }
    }

    /// @notice Creators and the treasury withdraw their own balances. Never paused, never pushed.
    function withdrawEarnings(address token) external nonReentrant {
        uint256 amount = balances[msg.sender][token];
        if (amount == 0) revert NothingToWithdraw();
        balances[msg.sender][token] = 0;
        _send(token, msg.sender, amount);
        emit Withdrawn(msg.sender, token, amount);
    }

    // ───────────── Views ─────────────

    function isRentalActive(uint256 rentalId) external view returns (bool) {
        return rentals[rentalId].expiresAt > block.timestamp;
    }

    function rentalInfo(uint256 rentalId) external view returns (address renter, uint256 agentId, uint64 expiresAt, uint32 pinnedVersion) {
        Rental storage r = rentals[rentalId];
        if (r.renter == address(0)) revert UnknownRental();
        return (r.renter, r.agentId, r.expiresAt, r.version);
    }

    function quote(uint256 agentId, uint32 planDays, address token) public view returns (uint256 amount, uint256 creatorAmount, uint256 platformAmount) {
        amount = prices[agentId][planDays][token];
        platformAmount = (amount * platformFeeBps) / BPS;
        creatorAmount = amount - platformAmount;
    }

    // ───────────── Admin ─────────────

    /// @notice Applies to new payments only; escrowed payments keep the split they were made with.
    function setPlatformFee(uint256 feeBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (feeBps > MAX_PLATFORM_FEE_BPS) revert FeeTooHigh();
        emit PlatformFeeChanged(platformFeeBps, feeBps);
        platformFeeBps = feeBps;
    }

    function setTreasury(address treasury_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryChanged(treasury_);
    }

    /// @notice Only enable tokens whose address and decimals were verified against the issuer's docs.
    function setTokenAllowed(address token, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        allowedTokens[token] = allowed;
        emit TokenAllowed(token, allowed);
    }

    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ───────────── Internals ─────────────

    function _collect(uint256 rentalId, uint256 agentId, uint32 planDays, address token)
        private
        returns (uint256 paymentId, uint256 amount, uint256 creatorAmount, uint256 platformAmount)
    {
        if (!allowedTokens[token]) revert TokenNotAllowed();
        (amount, creatorAmount, platformAmount) = quote(agentId, planDays, token);
        if (amount == 0) revert PlanUnavailable();
        if (token == ETH) {
            if (msg.value != amount) revert WrongPayment();
        } else {
            if (msg.value != 0) revert WrongPayment();
            IERC20 erc20 = IERC20(token);
            uint256 before = erc20.balanceOf(address(this));
            erc20.safeTransferFrom(msg.sender, address(this), amount);
            // Reject fee-on-transfer tokens: the escrow must hold exactly what it accounts for.
            if (erc20.balanceOf(address(this)) - before != amount) revert WrongPayment();
        }
        paymentId = nextPaymentId++;
        payments[paymentId] = Payment({
            rentalId: rentalId,
            token: token,
            payout: registry.payoutOf(agentId),
            creatorAmount: creatorAmount,
            platformAmount: platformAmount,
            releaseAt: uint64(block.timestamp) + REFUND_WINDOW,
            settled: false
        });
    }

    function _send(address token, address to, uint256 amount) private {
        if (token == ETH) {
            (bool ok,) = payable(to).call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }
}
