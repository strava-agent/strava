import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { anyUint } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { DAY, deploySystem, ETH, rentAndFund, swapData } from "./fixture";

describe("AgentRegistry", () => {
  it("registers agents as pending and lets reviewers activate them", async () => {
    const s = await loadFixture(deploySystem);
    await s.registry.connect(s.stranger).registerAgent(s.stranger.address, "uri", ethers.id("x"), "v1");
    expect(await s.registry.isRentable(2)).to.equal(false);
    await expect(s.registry.connect(s.stranger).setStatus(2, 2)).to.be.revertedWithCustomError(s.registry, "AccessControlUnauthorizedAccount");
    await s.registry.setStatus(2, 2);
    expect(await s.registry.isRentable(2)).to.equal(true);
  });

  it("only lets the creator publish versions", async () => {
    const s = await loadFixture(deploySystem);
    await expect(s.registry.connect(s.stranger).publishVersion(s.agentId, ethers.id("v2"), "v2")).to.be.revertedWithCustomError(s.registry, "NotCreator");
    await s.registry.connect(s.creator).publishVersion(s.agentId, ethers.id("v2"), "v2");
    expect(await s.registry.latestVersion(s.agentId)).to.equal(2);
  });
});

describe("RentalMarketplace", () => {
  it("collects ETH, pins the version and splits 85/15 after settlement", async () => {
    const s = await loadFixture(deploySystem);
    const price = ethers.parseEther("0.01");
    await expect(s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: price }))
      .to.emit(s.marketplace, "AgentRented")
      .withArgs(1, s.agentId, s.renter.address, ETH, price, ethers.parseEther("0.0085"), ethers.parseEther("0.0015"), anyUint, 1);

    // New version does not change the pinned version of the existing rental
    await s.registry.connect(s.creator).publishVersion(s.agentId, ethers.id("v2"), "v2");
    const [, , , pinned] = await s.marketplace.rentalInfo(1);
    expect(pinned).to.equal(1);

    await expect(s.marketplace.settle([1])).to.be.revertedWithCustomError(s.marketplace, "NotReleased");
    await time.increase(3601);
    await s.marketplace.settle([1]);
    expect(await s.marketplace.balances(s.creator.address, ETH)).to.equal(ethers.parseEther("0.0085"));
    expect(await s.marketplace.balances(s.treasury.address, ETH)).to.equal(ethers.parseEther("0.0015"));
    await expect(s.marketplace.connect(s.creator).withdrawEarnings(ETH)).to.changeEtherBalance(s.creator, ethers.parseEther("0.0085"));
  });

  it("accepts allow-listed ERC-20 payments with exact accounting", async () => {
    const s = await loadFixture(deploySystem);
    const usdg = await s.usdg.getAddress();
    await s.usdg.mint(s.renter.address, 10_000_000n);
    await s.usdg.connect(s.renter).approve(await s.marketplace.getAddress(), 10_000_000n);
    await s.marketplace.connect(s.renter).rent(s.agentId, 30, usdg);
    const payment = await s.marketplace.payments(1);
    expect(payment.creatorAmount).to.equal(8_500_000n);
    expect(payment.platformAmount).to.equal(1_500_000n);
  });

  it("rejects wrong payments, unpriced plans, self-rentals and double rentals", async () => {
    const s = await loadFixture(deploySystem);
    await expect(s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: 1 })).to.be.revertedWithCustomError(s.marketplace, "WrongPayment");
    await expect(s.marketplace.connect(s.renter).rent(s.agentId, 7, ETH, { value: 1 })).to.be.revertedWithCustomError(s.marketplace, "PlanUnavailable");
    await expect(s.marketplace.connect(s.creator).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") })).to.be.revertedWithCustomError(s.marketplace, "CreatorCannotRent");
    await s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") });
    await expect(s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") })).to.be.revertedWithCustomError(s.marketplace, "AlreadyRenting");
  });

  it("refunds unused rentals inside the refund window only", async () => {
    const s = await loadFixture(deploySystem);
    await s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") });
    await expect(s.marketplace.connect(s.renter).cancel(1)).to.changeEtherBalance(s.renter, ethers.parseEther("0.01"));
    expect(await s.marketplace.isRentalActive(1)).to.equal(false);

    await s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") });
    await time.increase(3601);
    await expect(s.marketplace.connect(s.renter).cancel(2)).to.be.revertedWithCustomError(s.marketplace, "RefundWindowClosed");
  });

  it("renews from the current expiry and expires on time", async () => {
    const s = await loadFixture(deploySystem);
    await s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") });
    const [, , before] = await s.marketplace.rentalInfo(1);
    await s.marketplace.connect(s.renter).renew(1, 30, ETH, { value: ethers.parseEther("0.01") });
    const [, , after] = await s.marketplace.rentalInfo(1);
    expect(after - before).to.equal(BigInt(30 * DAY));
    await time.increase(61 * DAY);
    expect(await s.marketplace.isRentalActive(1)).to.equal(false);
  });

  it("caps the platform fee and applies changes to new payments only", async () => {
    const s = await loadFixture(deploySystem);
    await expect(s.marketplace.setPlatformFee(3001)).to.be.revertedWithCustomError(s.marketplace, "FeeTooHigh");
    await s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") });
    await s.marketplace.setPlatformFee(3000);
    expect((await s.marketplace.payments(1)).platformAmount).to.equal(ethers.parseEther("0.0015"));
  });

  it("blocks rentals while paused or when the creator disables them", async () => {
    const s = await loadFixture(deploySystem);
    await s.registry.connect(s.creator).setRentalsEnabled(s.agentId, false);
    await expect(s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") })).to.be.revertedWithCustomError(s.marketplace, "NotRentable");
    await s.registry.connect(s.creator).setRentalsEnabled(s.agentId, true);
    await s.marketplace.pause();
    await expect(s.marketplace.connect(s.renter).rent(s.agentId, 30, ETH, { value: ethers.parseEther("0.01") })).to.be.revertedWithCustomError(s.marketplace, "EnforcedPause");
  });
});

describe("AgentVault", () => {
  it("only lets the renter open, fund and withdraw an account, even while paused", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    const base = await s.base.getAddress();
    await expect(s.vault.connect(s.creator).withdraw(accountId, base, 1)).to.be.revertedWithCustomError(s.vault, "NotOwner");
    await s.vault.pause();
    await expect(s.vault.connect(s.renter).withdraw(accountId, base, ethers.parseEther("1"))).to.changeTokenBalance(s.base, s.renter, ethers.parseEther("1"));
  });

  it("starts with trading disabled", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    expect((await s.vault.account(accountId)).permissions.tradingEnabled).to.equal(false);
  });

  it("rejects direct executeSwap calls", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    await expect(s.vault.connect(s.executor).executeSwap(accountId, await s.router.getAddress(), await s.base.getAddress(), await s.alt.getAddress(), 1, 1, "0x")).to.be.revertedWithCustomError(s.vault, "NotExecutionManager");
  });
});

describe("ExecutionManager", () => {
  const enableTrading = async (s: Awaited<ReturnType<typeof deploySystem>>, accountId: bigint) => {
    await s.vault.connect(s.renter).setPermissions(accountId, { tradingEnabled: true, allowBuy: true, allowSell: true, maxTradeSize: ethers.parseEther("0.2"), maxDailyBuyVolume: ethers.parseEther("0.5") });
    await s.vault.connect(s.renter).setTokenAllowed(accountId, await s.alt.getAddress(), true);
    await s.vault.connect(s.renter).setRouterAllowed(accountId, await s.router.getAddress(), true);
  };

  it("executes an approved buy and records it in PerformanceRegistry", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    await enableTrading(s, accountId);
    const [base, alt, router] = [await s.base.getAddress(), await s.alt.getAddress(), await s.router.getAddress()];
    const amount = ethers.parseEther("0.1");
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount))).to.emit(s.manager, "TradeExecuted");
    expect(await s.vault.balanceOf(accountId, alt)).to.equal(amount);
    expect(await s.vault.balanceOf(accountId, base)).to.equal(ethers.parseEther("0.9"));
    expect(await s.performance.tradeCount(s.agentId)).to.equal(1);
    // First trade ends refund eligibility
    await expect(s.marketplace.connect(s.renter).cancel(1)).to.be.revertedWithCustomError(s.marketplace, "RentalUsed");
    // Router approval is reset
    expect(await s.base.allowance(await s.vault.getAddress(), router)).to.equal(0);
  });

  it("enforces executor role, trading switch, router allowlists and size limits", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    const [base, alt, router] = [await s.base.getAddress(), await s.alt.getAddress(), await s.router.getAddress()];
    const amount = ethers.parseEther("0.1");
    const data = await swapData(s, base, alt, amount);
    await expect(s.manager.connect(s.stranger).executeSwap(accountId, router, base, alt, amount, amount, data)).to.be.revertedWithCustomError(s.manager, "AccessControlUnauthorizedAccount");
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, data)).to.be.revertedWithCustomError(s.vault, "TradingDisabled");
    await enableTrading(s, accountId);
    await s.vault.connect(s.renter).setRouterAllowed(accountId, router, false);
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, data)).to.be.revertedWithCustomError(s.vault, "RouterNotApproved");
    await s.vault.connect(s.renter).setRouterAllowed(accountId, router, true);
    await s.manager.setRouterVerified(router, false);
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, data)).to.be.revertedWithCustomError(s.manager, "RouterNotVerified");
    await s.manager.setRouterVerified(router, true);
    const big = ethers.parseEther("0.3");
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, big, big, await swapData(s, base, alt, big))).to.be.revertedWithCustomError(s.vault, "TradeTooLarge");
  });

  it("enforces daily buy volume", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    await enableTrading(s, accountId);
    const [base, alt, router] = [await s.base.getAddress(), await s.alt.getAddress(), await s.router.getAddress()];
    const amount = ethers.parseEther("0.2");
    for (let i = 0; i < 2; i++) await s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount));
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount))).to.be.revertedWithCustomError(s.vault, "DailyLimit");
  });

  it("reverts when the router returns less than minAmountOut or pulls more than approved", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    await enableTrading(s, accountId);
    const [base, alt, router] = [await s.base.getAddress(), await s.alt.getAddress(), await s.router.getAddress()];
    const amount = ethers.parseEther("0.1");
    await s.router.setShortchange(true);
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount))).to.be.revertedWithCustomError(s.vault, "SlippageExceeded");
    await s.router.setShortchange(false);
    await s.router.setOverpull(true);
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount))).to.be.revertedWithCustomError(s.vault, "SwapFailed");
  });

  it("after expiry allows exits back to the base token but blocks new buys", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    await enableTrading(s, accountId);
    const [base, alt, router] = [await s.base.getAddress(), await s.alt.getAddress(), await s.router.getAddress()];
    const amount = ethers.parseEther("0.1");
    await s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount));
    await time.increase(31 * DAY);
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount))).to.be.revertedWithCustomError(s.manager, "RentalExpired");
    await s.manager.connect(s.executor).executeSwap(accountId, router, alt, base, amount, amount, await swapData(s, alt, base, amount));
    expect(await s.vault.balanceOf(accountId, base)).to.equal(ethers.parseEther("1"));
  });

  it("emergency stop blocks execution until the renter clears it", async () => {
    const s = await loadFixture(deploySystem);
    const { accountId } = await rentAndFund(s);
    await enableTrading(s, accountId);
    await s.vault.connect(s.renter).emergencyStop(accountId);
    const [base, alt, router] = [await s.base.getAddress(), await s.alt.getAddress(), await s.router.getAddress()];
    const amount = ethers.parseEther("0.1");
    await expect(s.manager.connect(s.executor).executeSwap(accountId, router, base, alt, amount, amount, await swapData(s, base, alt, amount))).to.be.revertedWithCustomError(s.vault, "TradingDisabled");
  });
});

describe("PerformanceRegistry", () => {
  it("cannot be written by creators or admins directly", async () => {
    const s = await loadFixture(deploySystem);
    await expect(s.performance.connect(s.creator).recordTrade(1, 1, ETH, ETH, 1, 1)).to.be.revertedWithCustomError(s.performance, "AccessControlUnauthorizedAccount");
    await expect(s.performance.connect(s.admin).recordTrade(1, 1, ETH, ETH, 1, 1)).to.be.revertedWithCustomError(s.performance, "AccessControlUnauthorizedAccount");
  });
});

