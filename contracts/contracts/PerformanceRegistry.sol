// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title PerformanceRegistry
/// @notice Append-only log of fills executed through ExecutionManager. Nobody, including creators
///         and admins, can write arbitrary performance numbers or delete records: the only writer
///         is the RECORDER_ROLE, granted to ExecutionManager, and it can only append real fills.
///         Off-chain indexers derive ROI / drawdown / win rate from these records plus vault
///         deposit/withdraw events (time-weighted, net of fees and gas).
contract PerformanceRegistry is AccessControl {
    bytes32 public constant RECORDER_ROLE = keccak256("RECORDER_ROLE");

    struct TradeRecord {
        uint256 accountId;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 amountOut;
        uint64 timestamp;
        uint64 blockNumber;
    }

    mapping(uint256 => TradeRecord[]) private _trades; // agentId => fills
    mapping(uint256 => uint256) public tradeCount;

    event TradeRecorded(uint256 indexed agentId, uint256 indexed accountId, uint256 index, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);

    constructor(address admin) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    function recordTrade(uint256 agentId, uint256 accountId, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)
        external
        onlyRole(RECORDER_ROLE)
    {
        _trades[agentId].push(
            TradeRecord({
                accountId: accountId,
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                amountIn: amountIn,
                amountOut: amountOut,
                timestamp: uint64(block.timestamp),
                blockNumber: uint64(block.number)
            })
        );
        uint256 index = tradeCount[agentId]++;
        emit TradeRecorded(agentId, accountId, index, tokenIn, tokenOut, amountIn, amountOut);
    }

    function trade(uint256 agentId, uint256 index) external view returns (TradeRecord memory) {
        return _trades[agentId][index];
    }

    /// @notice Paginated read for indexers.
    function trades(uint256 agentId, uint256 offset, uint256 limit) external view returns (TradeRecord[] memory page) {
        TradeRecord[] storage all = _trades[agentId];
        if (offset >= all.length) return new TradeRecord[](0);
        uint256 end = offset + limit > all.length ? all.length : offset + limit;
        page = new TradeRecord[](end - offset);
        for (uint256 i = offset; i < end; i++) page[i - offset] = all[i];
    }
}
