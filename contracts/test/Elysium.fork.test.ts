import { expect } from "chai";
import { ethers } from "hardhat";
import { deploySystem } from "./fixture";

/**
 * Elysium mainnet (99901) fork tests for StravaV4Adapter: a renter's vault buys and sells $STRAVA in its
 * launch pool (native HYPE / STRAVA, dynamic fee, launchpad hook) through ExecutionManager.
 *
 *   FORK=1 FORK_CHAIN=elysium npx hardhat test test/Elysium.fork.test.ts
 *
 * Addresses: Uniswap sdk-core (ChainId.ELYSIUM); the pool key is the PoolManager's own Initialize event.
 */
const FORK = process.env.FORK === "1" && process.env.FORK_CHAIN === "elysium";
const WHYPE = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const POOL_MANAGER = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const STRAVA = "0x81b963c346a0375a019d0f1965386f5067be2d10";
const STRAVA_POOL_ID = "0xd66abac661a37d311b609f70adfadf9181830f2cd82fe9eef6f6a63ca285e72d";
const KEY = { currency0: ethers.ZeroAddress, currency1: STRAVA, fee: 0x800000, tickSpacing: 200, hooks: "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec" };

const erc20 = (address: string) =>
  new ethers.Contract(address, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], ethers.provider);
const poolId = (k: typeof KEY) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));

(FORK ? describe : describe.skip)("StravaV4Adapter (Elysium mainnet fork)", function () {
  it("the STRAVA pool key hashes to the PoolManager's pool id", async () => {
    expect((await ethers.provider.getNetwork()).chainId).to.equal(99901n);
    expect(poolId(KEY)).to.equal(STRAVA_POOL_ID);
  });

  it("a WHYPE vault buys STRAVA and sells it back through the adapter", async () => {
    const s = await deploySystem();
    const adapter: any = await (await ethers.getContractFactory("StravaV4Adapter")).deploy(POOL_MANAGER, WHYPE);
    const adapterAddr = await adapter.getAddress();
    await s.vault.setWeth(WHYPE);
    await s.manager.setRouterVerified(adapterAddr, true);

    // Renter opens a WHYPE account for their rental, allows STRAVA + the adapter, deposits 1 HYPE.
    const rentalId = await s.marketplace.connect(s.renter).rent.staticCall(s.agentId, 30, ethers.ZeroAddress, { value: ethers.parseEther("0.01") });
    await s.marketplace.connect(s.renter).rent(s.agentId, 30, ethers.ZeroAddress, { value: ethers.parseEther("0.01") });
    const accountId = await s.vault.connect(s.renter).openAccount.staticCall(rentalId, WHYPE);
    await s.vault.connect(s.renter).openAccount(rentalId, WHYPE);
    await s.vault.connect(s.renter).setTokenAllowed(accountId, STRAVA, true);
    await s.vault.connect(s.renter).setRouterAllowed(accountId, adapterAddr, true);
    await s.vault.connect(s.renter).setPermissions(accountId, { tradingEnabled: true, allowBuy: true, allowSell: true, maxTradeSize: ethers.parseEther("10"), maxDailyBuyVolume: 0 });
    await s.vault.connect(s.renter).depositETH(accountId, { value: ethers.parseEther("1") });

    const swap = async (zeroForOne: boolean, tokenIn: string, tokenOut: string, amountIn: bigint) => {
      const data = adapter.interface.encodeFunctionData("swapExactInputSingle", [KEY, zeroForOne, amountIn, 1n]);
      await s.manager.connect(s.executor).executeSwap(accountId, adapterAddr, tokenIn, tokenOut, amountIn, 1n, data);
    };

    await swap(true, WHYPE, STRAVA, ethers.parseEther("0.5"));
    const bought: bigint = await s.vault.balanceOf(accountId, STRAVA);
    expect(bought).to.be.gt(0n);
    await swap(false, STRAVA, WHYPE, bought);
    expect(await s.vault.balanceOf(accountId, STRAVA)).to.equal(0n);
    const whype: bigint = await s.vault.balanceOf(accountId, WHYPE);
    // 0.5 HYPE kept aside + the round trip, which loses the launch pool's ~3% per side and a little price impact.
    expect(whype).to.be.gt(ethers.parseEther("0.9"));
    expect(whype).to.be.lt(ethers.parseEther("1"));

    for (const t of [WHYPE, STRAVA]) expect(await erc20(t).balanceOf(adapterAddr)).to.equal(0n);
    expect(await ethers.provider.getBalance(adapterAddr)).to.equal(0n);
  });
});
