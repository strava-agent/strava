import { expect } from "chai";
import { ethers, network } from "hardhat";
import type { Signer } from "ethers";
import { deploySystem, type System } from "./fixture";

/**
 * Robinhood Chain mainnet (4663) fork tests for StravaV4Adapter and the V3 SwapRouter02 path.
 * Run with `pnpm --filter @agentex/contracts test:fork` (sets FORK=1). Skipped otherwise.
 * Everything happens on a local fork; nothing is sent to the live network.
 */
const FORK = process.env.FORK === "1";

const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const V4_QUOTER = "0x8dc178efb8111bb0973dd9d722ebeff267c98f94";
const WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const SWAP_ROUTER02 = "0xcaf681a66d020601342297493863e78c959e5cb2";

const PONS_HOOK = "0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044";
const LEGACY_HOOK = "0x332f85e7e323214b2d55286414b059ebb1f2a044";
const NOVAAI = "0x51250b135174ca09450ec01c4aff73cf69dbb590";
const PRIORS = "0xedbf91223639800bcd5756815caf908df3b890be";
const PEPONS = "0xfde368debe9e80f80785064a65719cec1f809dec";
const PONS_V1 = "0x39dbed3a2bd333467115de45665cc57f813c4571";

type Key = { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string };
// PoolIds of these keys were checked against https://ponsfamily.com/api/launches (keccak256(abi.encode(key))).
const NOVAAI_KEY: Key = { currency0: ethers.ZeroAddress, currency1: NOVAAI, fee: 0, tickSpacing: 200, hooks: PONS_HOOK };
const PRIORS_KEY: Key = { currency0: USDG, currency1: PRIORS, fee: 0, tickSpacing: 200, hooks: PONS_HOOK };
const PEPONS_KEY: Key = { currency0: ethers.ZeroAddress, currency1: PEPONS, fee: 10000, tickSpacing: 200, hooks: LEGACY_HOOK };

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function deposit() payable",
];
const QUOTER_ABI = [
  "function quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes)) returns (uint256 amountOut, uint256 gasEstimate)",
];
const ROUTER02_ABI = [
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)",
];
const PM_SWAP_EVENT = [
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
];

const keyTuple = (k: Key) => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks] as const;
const poolId = (k: Key) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], keyTuple(k)));

(FORK ? describe : describe.skip)("StravaV4Adapter (Robinhood Chain mainnet fork)", function () {
  let s: System;
  let adapter: any;
  let adapterAddr: string;
  let vaultAddr: string;
  let renters: Signer[];
  let wethAccount: bigint;
  let usdgAccount: bigint;
  const quoter = new ethers.Contract(V4_QUOTER, QUOTER_ABI, ethers.provider);
  const pmIface = new ethers.Interface(PM_SWAP_EVENT);
  const erc20 = (a: string) => new ethers.Contract(a, ERC20_ABI, ethers.provider);
  const fmt = (v: bigint, d = 18) => ethers.formatUnits(v, d);

  const quote = async (k: Key, zeroForOne: boolean, amountIn: bigint): Promise<bigint> => {
    const [out] = await quoter.quoteExactInputSingle.staticCall([keyTuple(k), zeroForOne, amountIn, "0x"]);
    return out;
  };

  /** Rent the agent with `renter`, open an account on `base`, enable trading and allow the given tokens. */
  const openAccount = async (renter: Signer, base: string, tokens: string[]) => {
    await s.marketplace.connect(renter).rent(s.agentId, 30, ethers.ZeroAddress, { value: ethers.parseEther("0.01") });
    const rentalId = (await s.marketplace.nextRentalId()) - 1n;
    await s.vault.connect(renter).openAccount(rentalId, base);
    const accountId = (await s.vault.nextAccountId()) - 1n;
    await s.vault.connect(renter).setPermissions(accountId, {
      tradingEnabled: true,
      allowBuy: true,
      allowSell: true,
      maxTradeSize: ethers.MaxUint256,
      maxDailyBuyVolume: 0,
    });
    await s.vault.connect(renter).setRouterAllowed(accountId, adapterAddr, true);
    await s.vault.connect(renter).setRouterAllowed(accountId, SWAP_ROUTER02, true);
    for (const t of tokens) await s.vault.connect(renter).setTokenAllowed(accountId, t, true);
    return accountId;
  };

  const expectAdapterEmpty = async (tokens: string[]) => {
    expect(await ethers.provider.getBalance(adapterAddr)).to.equal(0n);
    for (const t of [WETH, USDG, ...tokens]) expect(await erc20(t).balanceOf(adapterAddr)).to.equal(0n, `adapter holds ${t}`);
  };

  /** Executes an adapter swap through ExecutionManager and returns amounts, gas and the hook's cut. */
  const adapterSwap = async (accountId: bigint, k: Key, zeroForOne: boolean, amountIn: bigint, slippageBps = 100n) => {
    const tokenOf = (c: string) => (c === ethers.ZeroAddress ? WETH : c);
    const tokenIn = tokenOf(zeroForOne ? k.currency0 : k.currency1);
    const tokenOut = tokenOf(zeroForOne ? k.currency1 : k.currency0);
    const quoted = await quote(k, zeroForOne, amountIn);
    const minOut = (quoted * (10_000n - slippageBps)) / 10_000n;
    const data = adapter.interface.encodeFunctionData("swapExactInputSingle", [keyTuple(k), zeroForOne, amountIn, minOut]);

    const inBefore = await s.vault.balanceOf(accountId, tokenIn);
    const outBefore = await s.vault.balanceOf(accountId, tokenOut);
    const tx = await s.manager.connect(s.executor).executeSwap(accountId, adapterAddr, tokenIn, tokenOut, amountIn, minOut, data);
    const receipt = (await tx.wait())!;
    const received = (await s.vault.balanceOf(accountId, tokenOut)) - outBefore;
    const spent = inBefore - (await s.vault.balanceOf(accountId, tokenIn));

    // Pool-level swap amounts (exclude hook deltas) vs. what the adapter actually paid/received.
    const pmLog = receipt.logs.find((l) => l.address.toLowerCase() === POOL_MANAGER && l.topics[0] === pmIface.getEvent("Swap")!.topicHash)!;
    const ev = pmIface.parseLog(pmLog)!;
    const a0 = BigInt(ev.args.amount0), a1 = BigInt(ev.args.amount1);
    const [poolIn, poolOut] = zeroForOne ? [-a0, a1] : [-a1, a0];

    expect(received).to.be.gte(minOut);
    await expectAdapterEmpty([tokenIn, tokenOut]);
    return { quoted, minOut, received, spent, gas: receipt.gasUsed, poolIn, poolOut };
  };

  before(async function () {
    expect((await ethers.provider.getNetwork()).chainId).to.equal(4663n);
    s = await deploySystem();
    vaultAddr = await s.vault.getAddress();
    await s.vault.setWeth(WETH);

    const Adapter = await ethers.getContractFactory("StravaV4Adapter");
    adapter = await Adapter.deploy(POOL_MANAGER, WETH);
    adapterAddr = await adapter.getAddress();
    await s.manager.setRouterVerified(adapterAddr, true);
    await s.manager.setRouterVerified(SWAP_ROUTER02, true);

    renters = (await ethers.getSigners()).slice(6, 10);

    // WETH-base account funded with 2 ETH.
    wethAccount = await openAccount(renters[0], WETH, [NOVAAI, PEPONS, PONS_V1]);
    await s.vault.connect(renters[0]).depositETH(wethAccount, { value: ethers.parseEther("2") });

    // USDG-base account: buy USDG with ETH on the V3 WETH/USDG 0.01% pool, then deposit.
    const r1 = renters[1];
    const router = new ethers.Contract(SWAP_ROUTER02, ROUTER02_ABI, r1);
    await router.exactInputSingle(
      { tokenIn: WETH, tokenOut: USDG, fee: 100, recipient: await r1.getAddress(), amountIn: ethers.parseEther("1"), amountOutMinimum: 1n, sqrtPriceLimitX96: 0n },
      { value: ethers.parseEther("1") },
    );
    const usdgBal: bigint = await erc20(USDG).balanceOf(await r1.getAddress());
    expect(usdgBal).to.be.gt(0n);
    usdgAccount = await openAccount(r1, USDG, [PRIORS]);
    await (erc20(USDG).connect(r1) as any).approve(vaultAddr, usdgBal);
    await s.vault.connect(r1).deposit(usdgAccount, USDG, usdgBal);
    console.log(`      [setup] 1 ETH -> ${fmt(usdgBal, 6)} USDG deposited`);
  });

  it("PoolKeys hash to the pool ids listed by the Pons API", async () => {
    expect(poolId(NOVAAI_KEY)).to.equal("0xa85f02f8e836e92912c8e0588f60b8868eedc154e558c10a1966269e5122b77c");
    expect(poolId(PRIORS_KEY)).to.equal("0xff7b3bd2db34d9ed8160e6dedf1d448777abaa1fa6fc8a31144930a1a656fd92");
    expect(poolId(PEPONS_KEY)).to.equal("0xc7b8d8176ec8bd0658e4c2b6f8e269bcd7b1b444bc2b1e68b653e128481f6454");
    expect(BigInt(USDG) < BigInt(PRIORS)).to.equal(true);
  });

  it("WETH account buys NOVAAI (native-ETH v4 pool + hook) and sells it back", async () => {
    const amountIn = ethers.parseEther("0.1");
    const buy = await adapterSwap(wethAccount, NOVAAI_KEY, true, amountIn);
    console.log(`      [NOVAAI buy ] in ${fmt(buy.spent)} WETH, quoted ${fmt(buy.quoted)}, received ${fmt(buy.received)} NOVAAI, gas ${buy.gas}`);
    console.log(`                    pool-level: in ${fmt(buy.poolIn)} ETH, out ${fmt(buy.poolOut)} NOVAAI`);
    expect(buy.spent).to.equal(amountIn);
    expect(buy.received).to.equal(buy.quoted); // same block state -> exact match with V4Quoter

    const sell = await adapterSwap(wethAccount, NOVAAI_KEY, false, buy.received);
    console.log(`      [NOVAAI sell] in ${fmt(sell.spent)} NOVAAI, quoted ${fmt(sell.quoted)}, received ${fmt(sell.received)} WETH, gas ${sell.gas}`);
    console.log(`                    pool-level: in ${fmt(sell.poolIn)} NOVAAI, out ${fmt(sell.poolOut)} ETH`);
    expect(sell.received).to.equal(sell.quoted);
    expect(await s.vault.balanceOf(wethAccount, NOVAAI)).to.equal(0n);
    console.log(`      [NOVAAI round trip] 0.1 WETH -> ${fmt(sell.received)} WETH (${Number((amountIn - sell.received) * 10000n / amountIn) / 100}% lost)`);
  });

  it("USDG account buys PRIORS (USDG/PRIORS v4 pool + hook) and sells it back", async () => {
    const amountIn = 100_000_000n; // 100 USDG
    const buy = await adapterSwap(usdgAccount, PRIORS_KEY, true, amountIn);
    console.log(`      [PRIORS buy ] in ${fmt(buy.spent, 6)} USDG, quoted ${fmt(buy.quoted)}, received ${fmt(buy.received)} PRIORS, gas ${buy.gas}`);
    console.log(`                    pool-level: in ${fmt(buy.poolIn, 6)} USDG, out ${fmt(buy.poolOut)} PRIORS`);
    expect(buy.received).to.equal(buy.quoted);

    const sell = await adapterSwap(usdgAccount, PRIORS_KEY, false, buy.received);
    console.log(`      [PRIORS sell] in ${fmt(sell.spent)} PRIORS, quoted ${fmt(sell.quoted, 6)}, received ${fmt(sell.received, 6)} USDG, gas ${sell.gas}`);
    console.log(`                    pool-level: in ${fmt(sell.poolIn)} PRIORS, out ${fmt(sell.poolOut, 6)} USDG`);
    expect(sell.received).to.equal(sell.quoted);
    expect(await s.vault.balanceOf(usdgAccount, PRIORS)).to.equal(0n);
  });

  it("WETH account buys PEPONS (legacy Pons v4 stack) and sells it back", async () => {
    const amountIn = ethers.parseEther("0.05");
    const buy = await adapterSwap(wethAccount, PEPONS_KEY, true, amountIn);
    console.log(`      [PEPONS buy ] in ${fmt(buy.spent)} WETH, quoted ${fmt(buy.quoted)}, received ${fmt(buy.received)} PEPONS, gas ${buy.gas}`);
    console.log(`                    pool-level: in ${fmt(buy.poolIn)} ETH, out ${fmt(buy.poolOut)} PEPONS`);
    expect(buy.received).to.equal(buy.quoted);
    const sell = await adapterSwap(wethAccount, PEPONS_KEY, false, buy.received);
    console.log(`      [PEPONS sell] in ${fmt(sell.spent)} PEPONS, quoted ${fmt(sell.quoted)}, received ${fmt(sell.received)} WETH, gas ${sell.gas}`);
    expect(sell.received).to.equal(sell.quoted);
  });

  it("reverts a buy with an impossible minAmountOut and leaves the account untouched", async () => {
    const amountIn = ethers.parseEther("0.01");
    const quoted = await quote(NOVAAI_KEY, true, amountIn);
    const data = adapter.interface.encodeFunctionData("swapExactInputSingle", [keyTuple(NOVAAI_KEY), true, amountIn, quoted * 2n]);
    const before = await s.vault.balanceOf(wethAccount, WETH);
    await expect(
      s.manager.connect(s.executor).executeSwap(wethAccount, adapterAddr, WETH, NOVAAI, amountIn, quoted * 2n, data),
    ).to.be.revertedWithCustomError(s.vault, "SwapFailed");
    expect(await s.vault.balanceOf(wethAccount, WETH)).to.equal(before);
    // And directly against the adapter, the adapter's own check fires.
    const stranger = s.stranger;
    const weth = erc20(WETH).connect(stranger) as any;
    await weth.deposit({ value: amountIn });
    await weth.approve(adapterAddr, amountIn);
    await expect(adapter.connect(stranger).swapExactInputSingle(keyTuple(NOVAAI_KEY), true, amountIn, quoted * 2n))
      .to.be.revertedWithCustomError(adapter, "InsufficientOutput");
    await expectAdapterEmpty([NOVAAI]);
  });

  it("rejects unlockCallback from an EOA, from the PoolManager outside a swap, and swaps without approval", async () => {
    await expect(adapter.connect(s.stranger).unlockCallback("0x")).to.be.revertedWithCustomError(adapter, "NotPoolManager");

    await network.provider.request({ method: "hardhat_impersonateAccount", params: [POOL_MANAGER] });
    await network.provider.request({ method: "hardhat_setBalance", params: [POOL_MANAGER, "0xDE0B6B3A7640000"] });
    const pm = await ethers.getSigner(POOL_MANAGER);
    await expect(adapter.connect(pm).unlockCallback("0x")).to.be.revertedWithCustomError(adapter, "NotPoolManager");
    await network.provider.request({ method: "hardhat_stopImpersonatingAccount", params: [POOL_MANAGER] });

    // Stray ETH is refused.
    await expect(s.stranger.sendTransaction({ to: adapterAddr, value: 1n })).to.be.revertedWithCustomError(adapter, "UnexpectedEth");

    // Caller has WETH but never approved the adapter.
    const fresh = (await ethers.getSigners())[12];
    await (erc20(WETH).connect(fresh) as any).deposit({ value: ethers.parseEther("0.01") });
    await expect(adapter.connect(fresh).swapExactInputSingle(keyTuple(NOVAAI_KEY), true, ethers.parseEther("0.01"), 1n)).to.be.reverted;
  });

  it("a direct (non-vault) caller gets the output and nobody else", async () => {
    const caller = (await ethers.getSigners())[13];
    const amountIn = ethers.parseEther("0.01");
    const weth = erc20(WETH).connect(caller) as any;
    await weth.deposit({ value: amountIn });
    await weth.approve(adapterAddr, amountIn);
    const quoted = await quote(NOVAAI_KEY, true, amountIn);
    await adapter.connect(caller).swapExactInputSingle(keyTuple(NOVAAI_KEY), true, amountIn, quoted);
    expect(await erc20(NOVAAI).balanceOf(await caller.getAddress())).to.equal(quoted);
    expect(await erc20(WETH).balanceOf(await caller.getAddress())).to.equal(0n);
    await expectAdapterEmpty([NOVAAI]);
  });

  it("WETH account buys v1 PONS through SwapRouter02 (V3, no adapter) and sells it back", async () => {
    const iface = new ethers.Interface(ROUTER02_ABI);
    const v3 = async (tokenIn: string, tokenOut: string, amountIn: bigint) => {
      const data = iface.encodeFunctionData("exactInputSingle", [
        { tokenIn, tokenOut, fee: 10000, recipient: vaultAddr, amountIn, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n },
      ]);
      const outBefore = await s.vault.balanceOf(wethAccount, tokenOut);
      const tx = await s.manager.connect(s.executor).executeSwap(wethAccount, SWAP_ROUTER02, tokenIn, tokenOut, amountIn, 1n, data);
      const gas = (await tx.wait())!.gasUsed;
      return { received: (await s.vault.balanceOf(wethAccount, tokenOut)) - outBefore, gas };
    };
    const buy = await v3(WETH, PONS_V1, ethers.parseEther("0.05"));
    console.log(`      [PONS v3 buy ] 0.05 WETH -> ${fmt(buy.received)} PONS, gas ${buy.gas}`);
    expect(buy.received).to.be.gt(0n);
    const sell = await v3(PONS_V1, WETH, buy.received);
    console.log(`      [PONS v3 sell] ${fmt(buy.received)} PONS -> ${fmt(sell.received)} WETH, gas ${sell.gas}`);
    expect(sell.received).to.be.gt(0n);
    expect(await s.vault.balanceOf(wethAccount, PONS_V1)).to.equal(0n);
  });
});
