// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// Test-only contracts. Never deployed outside the local Hardhat network.

contract MockERC20 is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name, string memory symbol, uint8 decimals_) ERC20(name, symbol) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Fixed-rate router. `rateBps` of tokenIn value is returned (10_000 = 1:1).
contract MockRouter {
    uint256 public rateBps = 10_000;
    bool public shortchange;
    bool public overpull;

    function setRate(uint256 rateBps_) external {
        rateBps = rateBps_;
    }

    function setShortchange(bool value) external {
        shortchange = value;
    }

    function setOverpull(bool value) external {
        overpull = value;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, address recipient) external returns (uint256 amountOut) {
        uint256 pull = overpull ? amountIn + 1 : amountIn;
        IERC20(tokenIn).transferFrom(msg.sender, address(this), pull);
        amountOut = (amountIn * rateBps) / 10_000;
        if (shortchange) amountOut = amountOut / 2;
        IERC20(tokenOut).transfer(recipient, amountOut);
    }
}

/// Rejects ETH so we can test that marketplace refunds/withdrawals fail safely.
contract RejectingReceiver {
    receive() external payable {
        revert("no");
    }
}
